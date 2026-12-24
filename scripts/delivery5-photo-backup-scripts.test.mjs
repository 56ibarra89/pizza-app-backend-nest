import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { importProductPhotos } from "./import-product-photos.mjs";
import {
  evaluateRestoreReport,
  isCompleteSqlDump,
  REQUIRED_CORE_TABLES,
} from "./verify-isolated-restore.mjs";

const webp = Buffer.from("RIFF0000WEBPcontenido", "latin1");

test("import-product-photos simula, importa y separa faltantes e inválidas sin borrar archivos", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pos-import-"));
  try {
    await writeFile(path.join(directory, "v-ok.webp"), webp);
    await writeFile(path.join(directory, "v-corta.webp"), webp.subarray(0, 14));
    await writeFile(path.join(directory, "v-cambio.webp"), webp);
    const rows = ["ok", "corta", "cambio", "falta"].map((id) => ({
      productId: id,
      version: `v-${id}`,
      byteSize: webp.length,
    }));
    const updates = [];
    const prisma = {
      productPhoto: {
        findMany: async () => rows,
        updateMany: async (args) => {
          updates.push(args);
          return { count: args.where.productId === "cambio" ? 0 : 1 };
        },
      },
    };

    const preview = await importProductPhotos(prisma, directory, false);
    assert.deepEqual(preview.ready, ["ok", "cambio"]);
    assert.equal(updates.length, 0);

    const report = await importProductPhotos(prisma, directory, true);
    assert.deepEqual(report.imported, ["ok"]);
    assert.deepEqual(report.changed, ["cambio"]);
    assert.deepEqual(report.missing, ["falta"]);
    assert.deepEqual(report.invalid, ["corta"]);
    assert.deepEqual(updates[0].where, { productId: "ok", version: "v-ok", data: null });
    assert.equal(
      updates[0].data.sha256,
      createHash("sha256").update(webp).digest("hex"),
    );
    assert.equal((await readdir(directory)).length, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("verify-isolated-restore reconoce volcados truncados y copias parciales de fotos", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pos-dump-"));
  try {
    const file = path.join(directory, "copia.sql");
    await writeFile(file, "SELECT 1;\n");
    assert.equal(await isCompleteSqlDump(file), false);
    // pg_dump reciente agrega \unrestrict después de la marca final.
    await writeFile(
      file,
      "SELECT 1;\n--\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict abc\n",
    );
    assert.equal(await isCompleteSqlDump(file), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }

  const base = {
    coreTablesCount: REQUIRED_CORE_TABLES.length,
    users: { activeTotal: 1, activeAdmins: 1 },
    catalog: { activeCategories: 1, activeProducts: 1 },
    orders: { total: 0 },
    payments: { totalCount: 0 },
    shifts: { total: 0 },
    correlativos: [],
  };
  const passed = (photos) => evaluateRestoreReport({ ...base, photos }).passed;
  assert.equal(passed({ total: 0, withoutData: 0, corrupt: 0 }), true);
  assert.equal(passed({ total: 2, withoutData: 0, corrupt: 0 }), true);
  assert.equal(passed({ total: 2, withoutData: 1, corrupt: 0 }), false);
  assert.equal(passed({ total: 2, withoutData: 0, corrupt: 1 }), false);
});
