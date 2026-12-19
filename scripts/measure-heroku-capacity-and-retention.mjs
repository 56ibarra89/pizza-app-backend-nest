import { pathToFileURL } from "node:url";

const MB_BYTES = 1024 * 1024;
export const WARNING_PERCENT = 70;
export const CRITICAL_PERCENT = 85;
export const ECO_POOL_MONTHLY_HOURS = 1000;

export function estimateTwelveMonthStorageProjection({
  baselineMb = 11.5,
  dailyOrders = 100,
  avgItemsPerOrder = 3,
  avgPaymentsPerOrder = 1.2,
  outboxRetentionDays = 14,
  planMaxMb = 1024,
} = {}) {
  const annualOrders = dailyOrders * 365;
  // Tamaño representativo en PostgreSQL con índices B-Tree + TOAST ligero:
  // Order (~1.4 KB con índices), OrderItem (~0.85 KB c/u), Payment (~0.65 KB c/u),
  // Shift/CashExpense prorrateados (~0.18 KB/orden), SyncEntityVersion (~0.28 KB/orden).
  const bytesPerRetainedOrder =
    1434 +
    Math.round(avgItemsPerOrder * 870) +
    Math.round(avgPaymentsPerOrder * 665) +
    185 +
    286;

  // Ventana corta (14 días) de recibos de idempotencia y cola en Heroku
  const retainedReceiptEvents = Math.round(dailyOrders * 2.5 * outboxRetentionDays);
  const receiptQueueBytes = retainedReceiptEvents * 720;

  const commercialBytes = annualOrders * bytesPerRetainedOrder;
  const totalBytes =
    Math.round(baselineMb * MB_BYTES) + commercialBytes + receiptQueueBytes;
  const projectedMb = Number((totalBytes / MB_BYTES).toFixed(2));
  const usagePercent = Number(((projectedMb / planMaxMb) * 100).toFixed(2));
  const warningMb = Number(((planMaxMb * WARNING_PERCENT) / 100).toFixed(2));
  const criticalMb = Number(((planMaxMb * CRITICAL_PERCENT) / 100).toFixed(2));

  let alertLevel = "OK";
  if (usagePercent >= CRITICAL_PERCENT) {
    alertLevel = "CRITICAL_85";
  } else if (usagePercent >= WARNING_PERCENT) {
    alertLevel = "WARNING_70";
  }

  return {
    baselineMb,
    dailyOrders,
    annualOrders,
    bytesPerRetainedOrder,
    receiptQueueMb: Number((receiptQueueBytes / MB_BYTES).toFixed(2)),
    projectedMb,
    planMaxMb,
    usagePercent,
    warningMb,
    criticalMb,
    alertLevel,
  };
}

export function estimateMonthlyEcoDynoHours({
  openHoursPerDay = 12,
  daysPerMonth = 31,
  offHoursOwnerConsultationsPerDay = 2,
  ecoSleepInactivityMinutes = 30,
  otherEcoAppsMonthlyHours = 0,
  monthlyPoolHours = ECO_POOL_MONTHLY_HOURS,
} = {}) {
  // Durante las horas abiertas con ventas continuas, el envío de lotes mantiene activo el dyno web,
  // más 30 min finales antes de dormir tras el cierre de caja.
  const activeStoreDailyHours = openHoursPerDay + ecoSleepInactivityMinutes / 60;
  // Cada consulta aislada del dueño fuera de horario despierta el dyno por 30 min (sin keep-alive).
  const offHoursConsultDailyHours =
    offHoursOwnerConsultationsPerDay * (ecoSleepInactivityMinutes / 60);

  const posAppDailyHours = Math.min(
    24,
    activeStoreDailyHours + offHoursConsultDailyHours,
  );
  const posAppMonthlyHours = Number(
    (posAppDailyHours * daysPerMonth).toFixed(1),
  );
  const totalAccountMonthlyHours = Number(
    (posAppMonthlyHours + otherEcoAppsMonthlyHours).toFixed(1),
  );
  const remainingPoolHours = Number(
    (monthlyPoolHours - totalAccountMonthlyHours).toFixed(1),
  );
  const poolUsagePercent = Number(
    ((totalAccountMonthlyHours / monthlyPoolHours) * 100).toFixed(1),
  );

  let status = "OK";
  if (totalAccountMonthlyHours > monthlyPoolHours) {
    status = "EXCEEDS_POOL";
  } else if (poolUsagePercent >= CRITICAL_PERCENT) {
    status = "CRITICAL_85";
  } else if (poolUsagePercent >= WARNING_PERCENT) {
    status = "WARNING_70";
  }

  return {
    openHoursPerDay,
    daysPerMonth,
    offHoursOwnerConsultationsPerDay,
    posAppMonthlyHours,
    otherEcoAppsMonthlyHours,
    totalAccountMonthlyHours,
    monthlyPoolHours,
    remainingPoolHours,
    poolUsagePercent,
    status,
  };
}

async function probeApiReadiness(apiBaseUrl) {
  const normalized = apiBaseUrl.replace(/\/+$/, "");
  const firstStart = performance.now();
  const firstRes = await fetch(`${normalized}/health/ready`, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(45_000),
    headers: { Accept: "application/json" },
  });
  const firstMs = Math.round(performance.now() - firstStart);
  if (!firstRes.ok) {
    throw new Error(`GET /health/ready respondió HTTP ${firstRes.status}`);
  }

  const warmStart = performance.now();
  const warmRes = await fetch(`${normalized}/health/ready`, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { Accept: "application/json" },
  });
  const warmMs = Math.round(performance.now() - warmStart);
  if (!warmRes.ok) {
    throw new Error(`Segunda medición /health/ready respondió HTTP ${warmRes.status}`);
  }

  return {
    firstProbeMs: firstMs,
    warmProbeMs: warmMs,
    likelyWokeSleepingEcoDyno: firstMs > 2500 && firstMs > warmMs * 3,
  };
}

async function fetchHerokuAccountEcoQuota(herokuApiToken) {
  const headers = {
    Accept: "application/vnd.heroku+json; version=3",
    Authorization: `Bearer ${herokuApiToken}`,
  };
  const userRes = await fetch("https://api.heroku.com/account", {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (!userRes.ok) {
    throw new Error(`Heroku /account respondió HTTP ${userRes.status}`);
  }
  const account = await userRes.json();
  const quotaRes = await fetch(
    `https://api.heroku.com/accounts/${encodeURIComponent(account.id)}/actions/get-quota`,
    {
      headers: {
        Accept: "application/vnd.heroku+json; version=3.account-quotas",
        Authorization: `Bearer ${herokuApiToken}`,
      },
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!quotaRes.ok) {
    throw new Error(
      `Heroku get-quota respondió HTTP ${quotaRes.status} (verifica permisos del token de Engels).`,
    );
  }
  const quota = await quotaRes.json();
  const usedSeconds = Number(quota.quota_used ?? 0);
  const quotaSeconds = Number(account.allow_tracking !== undefined ? (quota.account_quota ?? 3_600_000) : 3_600_000);
  const usedHours = Number((usedSeconds / 3600).toFixed(2));
  const totalHours = Number((quotaSeconds / 3600).toFixed(2));
  return {
    accountEmail: account.email,
    usedHours,
    totalHours,
    remainingHours: Number(Math.max(0, totalHours - usedHours).toFixed(2)),
    usagePercent: totalHours > 0 ? Number(((usedHours / totalHours) * 100).toFixed(2)) : 0,
    appsCount: Array.isArray(quota.apps) ? quota.apps.length : 0,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Uso: node scripts/measure-heroku-capacity-and-retention.mjs [--api-url <HTTPS_URL>] [--daily-orders <N>] [--open-hours <H>] [--other-eco-hours <H>]",
    );
    console.log(
      "Variables opcionales:",
    );
    console.log(
      "  POS_OWNER_TOKEN   Token JWT con permiso owner.read para consultar GET /owner/capacity y GET /owner/retention/preview",
    );
    console.log(
      "  HEROKU_API_TOKEN  Token de Heroku de Engels (solo lectura) para medir horas Eco reales consumidas en el mes",
    );
    return;
  }

  const readArg = (flag, fallback) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };

  const apiUrl = readArg("--api-url", process.env.SYNC_REMOTE_URL || "");
  const dailyOrders = Number.parseInt(readArg("--daily-orders", "100"), 10) || 100;
  const openHoursPerDay = Number.parseFloat(readArg("--open-hours", "12")) || 12;
  const otherEcoHours = Number.parseFloat(readArg("--other-eco-hours", "160")) || 0;

  console.log("=== Proyección representativa de PostgreSQL (12 meses móviles, Essential-0 1 GB) ===");
  for (const sampleOrders of [50, dailyOrders, 200]) {
    const proj = estimateTwelveMonthStorageProjection({
      baselineMb: 11.5,
      dailyOrders: sampleOrders,
      planMaxMb: 1024,
    });
    console.log(
      `  • ${proj.dailyOrders} pedidos/día (${proj.annualOrders}/año): ${proj.projectedMb} MB / ${proj.planMaxMb} MB (${proj.usagePercent}%) [${proj.alertLevel}] (umbrales 70%=${proj.warningMb} MB, 85%=${proj.criticalMb} MB)`,
    );
  }

  console.log("\n=== Presupuesto mensual de horas Eco de Heroku (bolsa compartida de 1,000 h) ===");
  const ecoModel = estimateMonthlyEcoDynoHours({
    openHoursPerDay,
    otherEcoAppsMonthlyHours: otherEcoHours,
  });
  console.log(
    `  • API POS (${ecoModel.openHoursPerDay} h/día operación + consultas fuera de horario, sin keep-alive): ${ecoModel.posAppMonthlyHours} h/mes`,
  );
  console.log(
    `  • Otras apps Eco en la cuenta (ej. pruebas): ${ecoModel.otherEcoAppsMonthlyHours} h/mes`,
  );
  console.log(
    `  • Total proyectado: ${ecoModel.totalAccountMonthlyHours} / ${ecoModel.monthlyPoolHours} h (${ecoModel.poolUsagePercent}%) [${ecoModel.status}] — Margen restante: ${ecoModel.remainingPoolHours} h`,
  );

  if (process.env.HEROKU_API_TOKEN?.trim()) {
    console.log("\n=== Consumo real de horas Eco en la cuenta de Heroku ===");
    const liveQuota = await fetchHerokuAccountEcoQuota(
      process.env.HEROKU_API_TOKEN.trim(),
    );
    console.log(
      `  • Cuenta ${liveQuota.accountEmail}: ${liveQuota.usedHours} / ${liveQuota.totalHours} h (${liveQuota.usagePercent}%), restantes=${liveQuota.remainingHours} h, apps con consumo=${liveQuota.appsCount}`,
    );
  }

  if (apiUrl) {
    console.log(`\n=== Medición de disponibilidad y arranque en ${apiUrl} ===`);
    const probe = await probeApiReadiness(apiUrl);
    console.log(
      `  • Primera consulta /health/ready: ${probe.firstProbeMs} ms | Consulta con dyno tibio: ${probe.warmProbeMs} ms | Despertó Eco dormido: ${probe.likelyWokeSleepingEcoDyno ? "SÍ" : "NO"}`,
    );

    const ownerToken = process.env.POS_OWNER_TOKEN?.trim();
    if (ownerToken) {
      const capRes = await fetch(`${apiUrl.replace(/\/+$/, "")}/owner/capacity`, {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${ownerToken}`,
        },
        signal: AbortSignal.timeout(20_000),
      });
      if (capRes.ok) {
        const cap = await capRes.json();
        console.log(
          `  • PostgreSQL real: ${cap.usedMb} MB / ${cap.planMaxMb} MB (${cap.usagePercent}%) [${cap.alertLevel}] — Pedidos=${cap.counts.orders}, Recibos=${cap.counts.syncReceipts}`,
        );
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
