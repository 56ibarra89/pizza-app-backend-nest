import "dotenv/config";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Descarga y descifra una copia guardada en la nube. No toca la base: el .sql resultante se
 * restaura desde Administración > Respaldos.
 *
 *   node scripts/recover-cloud-backup.mjs                          lista las copias
 *   node scripts/recover-cloud-backup.mjs <nombre.sql> <carpeta>   descarga y descifra
 *   node scripts/recover-cloud-backup.mjs <copia.sql.enc> <carpeta>   descifra un archivo
 *                                                    bajado a mano desde Cloudflare
 */
const require = createRequire(import.meta.url);
const load = (file) => {
  try {
    return require(`../dist/${file}`);
  } catch {
    throw new Error("Falta la compilación. Ejecuta primero: npm run build");
  }
};

function openStore() {
  const { readR2CredentialFile } = load("common/security/r2-credentials.js");
  const { CloudBackupStore } = load("backups/cloud-backup.store.js");
  const file = process.env.BACKUP_R2_CREDENTIAL_FILE?.trim();
  const store = file && CloudBackupStore.open(readR2CredentialFile(file));
  if (!store) {
    throw new Error("No se pudo leer BACKUP_R2_CREDENTIAL_FILE. También puedes bajar el archivo .enc desde Cloudflare y pasarlo a este comando.");
  }
  return store;
}

/** Devuelve el .sql firmado, listo para restaurar. */
export async function openCopy(encrypted, secret) {
  const { decryptBackup, deriveBackupEncryptionKey } = load("backups/backup-encryption.js");
  const { deriveBackupKey, readSignedDump } = load("backups/backup-integrity.js");
  const content = await decryptBackup(encrypted, deriveBackupEncryptionKey(secret));
  if (!content || !readSignedDump(content, deriveBackupKey(secret))) {
    throw new Error("La copia no se pudo abrir: PIN_PEPPER no es el que tenía el servidor al crearla o el archivo está dañado.");
  }
  return content;
}

async function main() {
  const [source, folder] = process.argv.slice(2);
  if (!source) {
    const copies = (await openStore().list()).sort((a, b) => b.filename.localeCompare(a.filename));
    for (const copy of copies) {
      console.log(`${copy.filename}  ${(copy.sizeBytes / 1048576).toFixed(1)} MB  ${copy.updatedAt?.toLocaleString("es-NI") ?? ""}`);
    }
    console.log(`${copies.length} copia(s) en la nube.`);
    return;
  }
  if (!folder) throw new Error("Indica la carpeta donde guardar el respaldo.");
  const secret = process.env.PIN_PEPPER?.trim();
  if (!secret || Buffer.byteLength(secret) < 32) {
    throw new Error("Falta PIN_PEPPER. Ejecuta el comando desde la carpeta del servidor.");
  }
  const isLocalFile = source.endsWith(".enc");
  const encrypted = isLocalFile ? await readFile(source) : await openStore().get(source);
  const target = path.join(folder, path.basename(source).replace(/\.enc$/, ""));
  // wx: nunca reemplaza un archivo existente.
  await writeFile(target, await openCopy(encrypted, secret), { flag: "wx" });
  console.log(`Copia recuperada y comprobada: ${target}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
