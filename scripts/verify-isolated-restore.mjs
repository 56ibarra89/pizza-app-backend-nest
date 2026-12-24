import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, appendFile, mkdir, open, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);

export const REQUIRED_CORE_TABLES = [
  "User",
  "Order",
  "OrderItem",
  "Payment",
  "Shift",
  "Product",
  "Category",
  "Correlativo",
  "AppConfig",
];

export function resolvePostgresBinary(binaryName) {
  const envKey = binaryName === "psql" ? "PSQL_PATH" : "PG_DUMP_PATH";
  if (process.env[envKey] && existsSync(process.env[envKey])) {
    return process.env[envKey];
  }
  const isWin = process.platform === "win32";
  const exe = isWin ? `${binaryName}.exe` : binaryName;
  if (isWin) {
    for (const ver of ["18", "17", "16", "15", "14"]) {
      for (const root of ["C:\\Program Files\\PostgreSQL", "C:\\Program Files (x86)\\PostgreSQL"]) {
        const candidate = path.join(root, ver, "bin", exe);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return exe;
}

export function parseDatabaseUrl(rawUrl) {
  if (!rawUrl) {
    throw new Error("Define DATABASE_URL o pasa --db-url con la conexión PostgreSQL.");
  }
  const parsed = new URL(rawUrl);
  return {
    host: parsed.hostname || "127.0.0.1",
    port: parsed.port || "5432",
    username: decodeURIComponent(parsed.username || "postgres"),
    password: decodeURIComponent(parsed.password || ""),
    database: parsed.pathname.replace(/^\//, "") || "pizza_app",
  };
}

export function sanitizeTempDbName(name) {
  if (!/^pizza_restore_drill_[a-z0-9_]+$/.test(name)) {
    throw new Error(`Nombre de base temporal inválido: ${name}`);
  }
  return name;
}

/** pg_dump escribe esta marca al terminar. Sin ella, la copia está truncada. */
export async function isCompleteSqlDump(filePath) {
  const file = await open(filePath, "r");
  try {
    const { size } = await file.stat();
    const tail = Buffer.alloc(Math.min(size, 1024));
    await file.read(tail, 0, tail.length, size - tail.length);
    return tail.includes("-- PostgreSQL database dump complete");
  } finally {
    await file.close();
  }
}

export const PHOTO_COLUMNS_SQL = `
SELECT COALESCE(string_agg(column_name, ','), '')
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'ProductPhoto';
`.trim();

/** Las copias anteriores a la fase 2.4.1 pueden no tener la tabla o la imagen. */
export function buildPhotoVerificationSql(columns) {
  if (!columns.includes("version")) return null;
  const hasData = columns.includes("data") && columns.includes("sha256");
  return `
SELECT json_build_object(
  'total', COUNT(*)::int,
  'withoutData', ${hasData ? `COUNT(*) FILTER (WHERE "data" IS NULL)::int` : "COUNT(*)::int"},
  'corrupt', ${hasData ? `COUNT(*) FILTER (WHERE "data" IS NOT NULL AND ("sha256" IS DISTINCT FROM encode(sha256("data"), 'hex') OR "byteSize" <> octet_length("data")))::int` : "0"},
  'items', COALESCE(json_agg(json_build_object(
    'productId', "productId", 'version', "version", 'byteSize', "byteSize"${hasData ? `, 'sha256', "sha256"` : ""}
  ) ORDER BY "productId"), '[]'::json)
)::text
FROM "ProductPhoto";
`.trim();
}

export function buildVerificationSql() {
  const tableList = REQUIRED_CORE_TABLES.map((t) => `'${t}'`).join(", ");
  return `
SELECT json_build_object(
  'coreTablesCount', (
    SELECT COUNT(*)::int
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name IN (${tableList})
  ),
  'catalog', json_build_object(
    'activeCategories', (SELECT COUNT(*)::int FROM "Category" WHERE "deletedAt" IS NULL),
    'activeProducts', (SELECT COUNT(*)::int FROM "Product" WHERE "deletedAt" IS NULL AND "isActive" = true),
    'activeCombos', (SELECT COUNT(*)::int FROM "Product" WHERE "deletedAt" IS NULL AND "isActive" = true AND "isCombo" = true),
    'activeExtras', (SELECT COUNT(*)::int FROM "CategoryExtra" WHERE "isActive" = true),
    'activeKitchens', (SELECT COUNT(*)::int FROM "Kitchen" WHERE "isActive" = true)
  ),
  'users', json_build_object(
    'activeTotal', (SELECT COUNT(*)::int FROM "User" WHERE "isActive" = true),
    'activeAdmins', (SELECT COUNT(*)::int FROM "User" WHERE "isActive" = true AND "role" = 'ADMIN')
  ),
  'orders', json_build_object(
    'total', (SELECT COUNT(*)::int FROM "Order"),
    'paid', (SELECT COUNT(*)::int FROM "Order" WHERE "status" = 'PAID'),
    'cancelled', (SELECT COUNT(*)::int FROM "Order" WHERE "status" = 'CANCELLED'),
    'open', (SELECT COUNT(*)::int FROM "Order" WHERE "status" NOT IN ('PAID', 'CANCELLED')),
    'invoicesIssued', (SELECT COUNT(*)::int FROM "Order" WHERE "invoiceNumber" IS NOT NULL),
    'paidTotalSum', COALESCE((SELECT ROUND(SUM("total")::numeric, 2) FROM "Order" WHERE "status" = 'PAID'), 0),
    'latestUpdatedAt', (SELECT MAX("updatedAt") FROM "Order")
  ),
  'payments', json_build_object(
    'totalCount', (SELECT COUNT(*)::int FROM "Payment"),
    'byCurrency', COALESCE((
      SELECT json_agg(row_to_json(t))
      FROM (
        SELECT "currency", COUNT(*)::int AS "count", ROUND(SUM("amount")::numeric, 2) AS "amountSum"
        FROM "Payment"
        GROUP BY "currency"
        ORDER BY "currency"
      ) t
    ), '[]'::json)
  ),
  'shifts', json_build_object(
    'total', (SELECT COUNT(*)::int FROM "Shift"),
    'open', (SELECT COUNT(*)::int FROM "Shift" WHERE "status" = 'OPEN'),
    'closed', (SELECT COUNT(*)::int FROM "Shift" WHERE "status" = 'CLOSED')
  ),
  'correlativos', COALESCE((
    SELECT json_agg(row_to_json(c))
    FROM (
      SELECT "prefix" AS "serie", "status" AS "estado", "currentNumber" AS "actual", "endNumber" AS "hasta"
      FROM "Correlativo"
      ORDER BY "createdAt" DESC
    ) c
  ), '[]'::json)
)::text;
`.trim();
}

export function buildPostBackupDeltaSql(cutoffIso) {
  const safeIso = new Date(cutoffIso).toISOString();
  return `
SELECT json_build_object(
  'cutoffIso', '${safeIso}',
  'ordersAfterCutoff', COALESCE((
    SELECT json_agg(row_to_json(o))
    FROM (
      SELECT "id", "status", "invoiceNumber", ROUND("total"::numeric, 2) AS "total", "updatedAt"
      FROM "Order"
      WHERE "updatedAt" > '${safeIso}'::timestamptz
      ORDER BY "updatedAt" ASC
    ) o
  ), '[]'::json),
  'shiftsClosedAfterCutoff', (
    SELECT COUNT(*)::int FROM "Shift"
    WHERE "closedAt" IS NOT NULL AND "closedAt" > '${safeIso}'::timestamptz
  )
)::text;
`.trim();
}

export function evaluateRestoreReport(summary) {
  const checks = [];
  checks.push({
    check: "Tablas esenciales presentes",
    ok: summary.coreTablesCount === REQUIRED_CORE_TABLES.length,
    detail: `${summary.coreTablesCount}/${REQUIRED_CORE_TABLES.length}`,
  });
  checks.push({
    check: "Usuarios administradores activos",
    ok: (summary.users?.activeAdmins ?? 0) >= 1,
    detail: `${summary.users?.activeAdmins ?? 0} admin(s) de ${summary.users?.activeTotal ?? 0} usuarios activos`,
  });
  checks.push({
    check: "Catálogo legible",
    ok:
      typeof summary.catalog?.activeCategories === "number" &&
      typeof summary.catalog?.activeProducts === "number",
    detail: `${summary.catalog?.activeCategories ?? 0} categorías, ${summary.catalog?.activeProducts ?? 0} productos (${summary.catalog?.activeCombos ?? 0} combos), ${summary.catalog?.activeExtras ?? 0} extras`,
  });
  checks.push({
    check: "Pedidos, pagos, facturas y turnos verificables",
    ok:
      typeof summary.orders?.total === "number" &&
      typeof summary.payments?.totalCount === "number" &&
      typeof summary.shifts?.total === "number",
    detail: `Pedidos=${summary.orders?.total ?? 0} (pagados=${summary.orders?.paid ?? 0}, facturas=${summary.orders?.invoicesIssued ?? 0}), Pagos=${summary.payments?.totalCount ?? 0}, Turnos=${summary.shifts?.total ?? 0}`,
  });
  checks.push({
    check: "Correlativos verificables",
    ok: Array.isArray(summary.correlativos),
    detail:
      summary.correlativos?.length > 0
        ? summary.correlativos
            .map((c) => `${c.serie}:${c.actual}/${c.hasta}(${c.estado})`)
            .join(", ")
        : "Sin series registradas aún",
  });

  if (summary.photos) {
    const { total, withoutData, corrupt } = summary.photos;
    checks.push({
      check: "Fotos del catálogo completas",
      ok: withoutData === 0 && corrupt === 0,
      detail:
        withoutData || corrupt
          ? `COPIA PARCIAL: ${total} referenciadas, ${withoutData} sin imagen, ${corrupt} con huella distinta`
          : `${total} referenciadas, todas con huella SHA-256 correcta`,
    });
  }

  return {
    passed: checks.every((c) => c.ok),
    checks,
  };
}

async function runPsql(psqlPath, creds, database, extraArgs) {
  return execFileAsync(
    psqlPath,
    [
      "-h",
      creds.host,
      "-p",
      creds.port,
      "-U",
      creds.username,
      "-d",
      database,
      "-v",
      "ON_ERROR_STOP=1",
      ...extraArgs,
    ],
    {
      env: {
        ...process.env,
        PGPASSWORD: creds.password,
      },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
}

async function main() {
  const [backupArg, ...args] = process.argv.slice(2);
  if (
    !backupArg ||
    backupArg === "--help" ||
    backupArg === "-h" ||
    args.includes("--help")
  ) {
    console.log(
      "Uso: node scripts/verify-isolated-restore.mjs <archivo-respaldo.sql> [--db-url <URL>] [--compare-live] [--keep-temp-db] [--report-out <reporte.json>]",
    );
    console.log(
      "Crea una base PostgreSQL temporal aislada, restaura el archivo .sql con transacción única, verifica tablas y conteos, mide duración y elimina la base temporal.",
    );
    return;
  }

  const backupPath = path.resolve(backupArg);
  if (!existsSync(backupPath)) {
    throw new Error(`No existe el archivo de respaldo: ${backupPath}`);
  }
  const fileStat = await stat(backupPath);
  if (fileStat.size === 0) {
    throw new Error("El archivo de respaldo está vacío.");
  }
  if (!(await isCompleteSqlDump(backupPath))) {
    throw new Error("El respaldo está incompleto: falta la marca final de pg_dump.");
  }

  const dbUrlIdx = args.indexOf("--db-url");
  const rawDbUrl =
    dbUrlIdx !== -1 && args[dbUrlIdx + 1]
      ? args[dbUrlIdx + 1]
      : process.env.DATABASE_URL;
  const compareLive = args.includes("--compare-live");
  const keepTempDb = args.includes("--keep-temp-db");
  const reportOutIdx = args.indexOf("--report-out");
  const reportOutPath =
    reportOutIdx !== -1 && args[reportOutIdx + 1]
      ? path.resolve(args[reportOutIdx + 1])
      : null;

  const creds = parseDatabaseUrl(rawDbUrl);
  const psqlPath = resolvePostgresBinary("psql");
  const tempDbName = sanitizeTempDbName(
    `pizza_restore_drill_${Date.now()}_${process.pid}`,
  );
  const tempScriptPath = path.join(
    os.tmpdir(),
    `${tempDbName}.sql`,
  );

  const tableListSql = REQUIRED_CORE_TABLES.map((t) => `'${t}'`).join(", ");
  const verificationBlock = `\nDO $$\nDECLARE c integer;\nBEGIN\n  SELECT COUNT(*)::int INTO c FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN (${tableListSql});\n  IF c < ${REQUIRED_CORE_TABLES.length} THEN\n    RAISE EXCEPTION 'Faltan tablas esenciales tras restaurar (% de ${REQUIRED_CORE_TABLES.length})', c;\n  END IF;\nEND $$;\n`;

  await copyFile(backupPath, tempScriptPath);
  await appendFile(tempScriptPath, verificationBlock, "utf8");

  console.log(`=== Ensayo de restauración aislada ===`);
  console.log(`Archivo origen : ${backupPath} (${(fileStat.size / (1024 * 1024)).toFixed(2)} MB)`);
  console.log(`Base temporal  : ${tempDbName} (la base '${creds.database}' NO se modifica)`);

  const startedAt = Date.now();
  await runPsql(psqlPath, creds, "postgres", [
    "-q",
    "-c",
    `CREATE DATABASE "${tempDbName}";`,
  ]);

  try {
    const restoreStart = Date.now();
    const restoreRes = await runPsql(psqlPath, creds, tempDbName, [
      "-q",
      "--single-transaction",
      "-f",
      tempScriptPath,
    ]);
    if (/(^|\n)\s*(psql:.*:\s*)?(ERROR|FATAL):/i.test(restoreRes.stderr ?? "")) {
      throw new Error(restoreRes.stderr.trim());
    }
    const restoreDurationMs = Date.now() - restoreStart;

    const verifyRes = await runPsql(psqlPath, creds, tempDbName, [
      "-t",
      "-A",
      "-c",
      buildVerificationSql(),
    ]);
    const summary = JSON.parse(verifyRes.stdout.trim());
    const queryText = async (sql) =>
      (await runPsql(psqlPath, creds, tempDbName, ["-t", "-A", "-c", sql])).stdout.trim();
    const photoColumns = (await queryText(PHOTO_COLUMNS_SQL)).split(",");
    const photoSql = buildPhotoVerificationSql(photoColumns);
    summary.photos = photoSql
      ? JSON.parse(await queryText(photoSql))
      : { total: 0, withoutData: 0, corrupt: 0, items: [] };
    const evaluation = evaluateRestoreReport(summary);

    let liveDelta = null;
    if (compareLive) {
      const cutoff =
        summary.orders?.latestUpdatedAt ?? fileStat.mtime.toISOString();
      const deltaRes = await runPsql(psqlPath, creds, creds.database, [
        "-t",
        "-A",
        "-c",
        buildPostBackupDeltaSql(cutoff),
      ]);
      liveDelta = JSON.parse(deltaRes.stdout.trim());
    }

    const totalDurationMs = Date.now() - startedAt;
    const report = {
      executedAt: new Date().toISOString(),
      backupFile: path.basename(backupPath),
      backupSizeBytes: fileStat.size,
      isolatedDatabase: tempDbName,
      restoreDurationMs,
      totalDurationMs,
      passed: evaluation.passed,
      checks: evaluation.checks,
      summary,
      ...(liveDelta ? { liveDelta } : {}),
    };

    console.log(
      `Tiempo de restauración psql: ${(restoreDurationMs / 1000).toFixed(2)} s (total con verificación: ${(totalDurationMs / 1000).toFixed(2)} s)`,
    );
    for (const item of evaluation.checks) {
      console.log(`  [${item.ok ? "OK" : "FALLO"}] ${item.check}: ${item.detail}`);
    }
    if (liveDelta) {
      console.log(
        `Operaciones en '${creds.database}' posteriores al corte (${liveDelta.cutoffIso}): ${liveDelta.ordersAfterCutoff.length} pedidos modificados/creados, ${liveDelta.shiftsClosedAfterCutoff} cierres de turno.`,
      );
    }

    if (reportOutPath) {
      await mkdir(path.dirname(reportOutPath), { recursive: true });
      await writeFile(reportOutPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      console.log(`Acta del ensayo guardada en: ${reportOutPath}`);
    }

    if (!evaluation.passed) {
      throw new Error("Una o más comprobaciones de integridad de la copia fallaron.");
    }
  } finally {
    await unlink(tempScriptPath).catch(() => undefined);
    if (!keepTempDb) {
      await runPsql(psqlPath, creds, "postgres", [
        "-q",
        "-c",
        `DROP DATABASE IF EXISTS "${tempDbName}";`,
      ]).catch((err) => {
        console.warn(`No se pudo eliminar la base temporal ${tempDbName}: ${err.message}`);
      });
      console.log(`Base temporal ${tempDbName} eliminada.`);
    } else {
      console.log(`Base temporal ${tempDbName} conservada (--keep-temp-db).`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
