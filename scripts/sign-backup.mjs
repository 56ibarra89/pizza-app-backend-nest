import "dotenv/config";
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";

/**
 * Firma respaldos propios creados antes de que el programa los firmara, o traídos de otra
 * instalación. Quien lo ejecuta responde por el origen del archivo.
 *
 *   node scripts/sign-backup.mjs <respaldo.sql> [otro.sql ...]
 */
const require = createRequire(import.meta.url);
const load = (file) => {
  try {
    return require(`../dist/backups/${file}`);
  } catch {
    throw new Error("Falta la compilación. Ejecuta primero: npm run build");
  }
};

async function main() {
  const files = process.argv.slice(2);
  if (!files.length) throw new Error("Indica al menos un archivo .sql.");
  const secret = process.env.PIN_PEPPER?.trim();
  if (!secret || Buffer.byteLength(secret) < 32) {
    throw new Error("Falta PIN_PEPPER. Ejecuta el comando desde la carpeta del servidor.");
  }
  const { buildSignatureLine, deriveBackupKey, readSignedDump } = load("backup-integrity.js");
  const { isCompleteSqlDump } = load("backup-upload.config.js");
  const key = deriveBackupKey(secret);

  for (const file of files) {
    const name = path.basename(file);
    if (!(await isCompleteSqlDump(file))) throw new Error(`${name}: está incompleto y no se firmó.`);
    const content = await readFile(file);
    if (readSignedDump(content, key)) {
      console.log(`${name}: ya estaba firmado.`);
      continue;
    }
    await appendFile(file, buildSignatureLine(content, key));
    console.log(`${name}: firmado.`);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
