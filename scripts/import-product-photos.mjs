import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";

/** Completa las fotos previas a la fase 2.4.1. Nunca borra ni modifica los WebP. */
export async function importProductPhotos(prisma, directory, apply) {
  const pending = await prisma.productPhoto.findMany({
    where: { data: null },
    select: { productId: true, version: true, byteSize: true },
    orderBy: { productId: "asc" },
  });
  const report = { ready: [], imported: [], changed: [], missing: [], invalid: [] };

  for (const { productId, version, byteSize } of pending) {
    let bytes;
    try {
      bytes = await readFile(path.join(directory, `${version}.webp`));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      report.missing.push(productId);
      continue;
    }
    const isWebp =
      bytes.toString("latin1", 0, 4) === "RIFF" &&
      bytes.toString("latin1", 8, 12) === "WEBP";
    if (!isWebp || bytes.length !== byteSize) {
      report.invalid.push(productId);
      continue;
    }
    if (!apply) {
      report.ready.push(productId);
      continue;
    }
    // La versión evita pisar una foto reemplazada durante la importación.
    const { count } = await prisma.productPhoto.updateMany({
      where: { productId, version, data: null },
      data: {
        data: new Uint8Array(bytes),
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    });
    (count ? report.imported : report.changed).push(productId);
  }
  return report;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Uso: node scripts/import-product-photos.mjs [--dir <carpeta>] [--apply]\nSin --apply solo muestra lo que haría. Los archivos WebP nunca se borran.",
    );
    return;
  }
  const apply = args.includes("--apply");
  const prisma = new PrismaClient();
  try {
    const [target] = await prisma.$queryRaw`
      SELECT current_database() AS database, inet_server_port() AS port`;
    const dirIndex = args.indexOf("--dir");
    const directory = path.resolve(
      (dirIndex !== -1 && args[dirIndex + 1]) ||
        process.env.PRODUCT_PHOTO_DIR?.trim() ||
        "storage/product-photos",
    );
    console.log(`Base: ${target.database} (puerto ${target.port})\nCarpeta: ${directory}`);
    const report = await importProductPhotos(prisma, directory, apply);
    console.log(
      apply
        ? `Importadas: ${report.imported.length}`
        : `Listas para importar: ${report.ready.length} (usa --apply para guardar)`,
    );
    if (report.changed.length) {
      console.log(`Reemplazadas durante la importación: ${report.changed.length}`);
    }
    for (const [label, ids] of [
      ["Sin archivo", report.missing],
      ["Archivo no válido o de otro tamaño", report.invalid],
    ]) {
      if (ids.length) console.log(`${label}: ${ids.length}\n  ${ids.join("\n  ")}`);
    }
    if (report.missing.length || report.invalid.length) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
