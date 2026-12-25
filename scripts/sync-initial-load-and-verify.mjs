import { Prisma, PrismaClient } from "@prisma/client";
import { pathToFileURL } from "node:url";

const BUSINESS_TIME_ZONE = "America/Managua";

const managuaFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: BUSINESS_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function toManaguaBusinessDate(dateInput) {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  return managuaFormatter.format(date);
}

export function buildDeterministicInitialEventId(
  originId,
  generation,
  entityType,
  entityId,
  versionDate,
) {
  const ms = (versionDate instanceof Date ? versionDate : new Date(versionDate)).getTime();
  return `init:${originId}:g${generation}:${entityType}:${entityId}:${ms}`;
}

function roundCents(value) {
  return Math.round(Number(value) * 100) / 100;
}

/**
 * Agrupa pedidos, facturas, anulaciones y pagos por día comercial America/Managua,
 * estado y moneda para conciliar origen local contra Heroku.
 */
export function aggregateCommercialRecordsForComparison(orders, shifts = []) {
  const byDay = new Map();

  function ensureDay(ymd) {
    let bucket = byDay.get(ymd);
    if (!bucket) {
      bucket = {
        businessDate: ymd,
        ordersTotal: 0,
        byStatus: {},
        invoicesIssuedCount: 0,
        cancelledInvoicesCount: 0,
        paidOrdersTotalNio: 0,
        cancelledOrdersTotalNio: 0,
        paymentsByCurrency: {},
      };
      byDay.set(ymd, bucket);
    }
    return bucket;
  }

  for (const order of orders) {
    // Excluir órdenes padre pagadas sin factura cuando fueron liquidadas íntegramente por subcuentas
    if (
      order.status === "PAID" &&
      !order.invoiceNumber &&
      Number(order.splitChildrenCount ?? 0) > 0
    ) {
      continue;
    }

    const effectiveDate = order.paidAt ?? order.timestamp;
    const ymd = toManaguaBusinessDate(effectiveDate);
    const day = ensureDay(ymd);

    day.ordersTotal += 1;
    day.byStatus[order.status] = (day.byStatus[order.status] ?? 0) + 1;

    if (order.invoiceNumber) {
      day.invoicesIssuedCount += 1;
      if (order.status === "CANCELLED") {
        day.cancelledInvoicesCount += 1;
      }
    }

    const totalNum = Number(order.total ?? 0);
    if (order.status === "PAID") {
      day.paidOrdersTotalNio = roundCents(day.paidOrdersTotalNio + totalNum);
      for (const payment of order.payments ?? []) {
        const currency = (payment.currency || "NIO").toUpperCase();
        const current = day.paymentsByCurrency[currency] ?? {
          count: 0,
          settledAmountNio: 0,
          originalAmount: 0,
        };
        current.count += 1;
        current.settledAmountNio = roundCents(
          current.settledAmountNio + Number(payment.amount ?? 0),
        );
        const orig =
          payment.originalAmount !== null && payment.originalAmount !== undefined
            ? Number(payment.originalAmount)
            : Number(payment.amount ?? 0);
        current.originalAmount =
          Math.round((current.originalAmount + orig) * 10000) / 10000;
        day.paymentsByCurrency[currency] = current;
      }
    } else if (order.status === "CANCELLED") {
      day.cancelledOrdersTotalNio = roundCents(
        day.cancelledOrdersTotalNio + totalNum,
      );
    }
  }

  const sortedDays = [...byDay.values()].sort((a, b) =>
    a.businessDate.localeCompare(b.businessDate),
  );

  return {
    days: sortedDays,
    totals: {
      ordersCount: sortedDays.reduce((s, d) => s + d.ordersTotal, 0),
      invoicesIssuedCount: sortedDays.reduce(
        (s, d) => s + d.invoicesIssuedCount,
        0,
      ),
      cancelledInvoicesCount: sortedDays.reduce(
        (s, d) => s + d.cancelledInvoicesCount,
        0,
      ),
      paidOrdersTotalNio: roundCents(
        sortedDays.reduce((s, d) => s + d.paidOrdersTotalNio, 0),
      ),
      shiftsCount: shifts.length,
      closedShiftsCount: shifts.filter((sh) => sh.status === "CLOSED").length,
    },
  };
}

export function compareCommercialSummaries(localSummary, remoteSummary) {
  const discrepancies = [];
  const allDates = new Set([
    ...localSummary.days.map((d) => d.businessDate),
    ...remoteSummary.days.map((d) => d.businessDate),
  ]);
  const localByDate = new Map(
    localSummary.days.map((d) => [d.businessDate, d]),
  );
  const remoteByDate = new Map(
    remoteSummary.days.map((d) => [d.businessDate, d]),
  );

  for (const date of [...allDates].sort()) {
    const loc = localByDate.get(date);
    const rem = remoteByDate.get(date);
    if (!loc || !rem) {
      discrepancies.push({
        businessDate: date,
        field: "dayPresence",
        local: loc ? loc.ordersTotal : 0,
        remote: rem ? rem.ordersTotal : 0,
      });
      continue;
    }

    for (const key of [
      "ordersTotal",
      "invoicesIssuedCount",
      "cancelledInvoicesCount",
      "paidOrdersTotalNio",
      "cancelledOrdersTotalNio",
    ]) {
      if (loc[key] !== rem[key]) {
        discrepancies.push({
          businessDate: date,
          field: key,
          local: loc[key],
          remote: rem[key],
        });
      }
    }

    const statuses = new Set([
      ...Object.keys(loc.byStatus),
      ...Object.keys(rem.byStatus),
    ]);
    for (const st of statuses) {
      if ((loc.byStatus[st] ?? 0) !== (rem.byStatus[st] ?? 0)) {
        discrepancies.push({
          businessDate: date,
          field: `status:${st}`,
          local: loc.byStatus[st] ?? 0,
          remote: rem.byStatus[st] ?? 0,
        });
      }
    }

    const currencies = new Set([
      ...Object.keys(loc.paymentsByCurrency),
      ...Object.keys(rem.paymentsByCurrency),
    ]);
    for (const cur of currencies) {
      const lCur = loc.paymentsByCurrency[cur] ?? {
        count: 0,
        settledAmountNio: 0,
        originalAmount: 0,
      };
      const rCur = rem.paymentsByCurrency[cur] ?? {
        count: 0,
        settledAmountNio: 0,
        originalAmount: 0,
      };
      if (
        lCur.count !== rCur.count ||
        lCur.settledAmountNio !== rCur.settledAmountNio ||
        Math.abs(lCur.originalAmount - rCur.originalAmount) > 0.0001
      ) {
        discrepancies.push({
          businessDate: date,
          field: `currency:${cur}`,
          local: lCur,
          remote: rCur,
        });
      }
    }
  }

  if (
    localSummary.totals.shiftsCount !== remoteSummary.totals.shiftsCount ||
    localSummary.totals.closedShiftsCount !==
      remoteSummary.totals.closedShiftsCount
  ) {
    discrepancies.push({
      businessDate: "GLOBAL",
      field: "shifts",
      local: {
        total: localSummary.totals.shiftsCount,
        closed: localSummary.totals.closedShiftsCount,
      },
      remote: {
        total: remoteSummary.totals.shiftsCount,
        closed: remoteSummary.totals.closedShiftsCount,
      },
    });
  }

  return {
    matches: discrepancies.length === 0,
    discrepancies,
  };
}

function serializeShiftRow(shift) {
  return {
    id: shift.id,
    startTime: shift.startTime.toISOString(),
    endTime: shift.endTime ? shift.endTime.toISOString() : null,
    openingAmount: shift.openingAmount.toString(),
    closingAmount: shift.closingAmount ? shift.closingAmount.toString() : null,
    cashSales: shift.cashSales.toString(),
    cardSales: shift.cardSales.toString(),
    appSales: shift.appSales.toString(),
    totalSales: shift.totalSales.toString(),
    expectedCash: shift.expectedCash ? shift.expectedCash.toString() : null,
    totalExpensesSnapshot: shift.totalExpensesSnapshot
      ? shift.totalExpensesSnapshot.toString()
      : null,
    cashDifference: shift.cashDifference ? shift.cashDifference.toString() : null,
    declaredCardAmount: shift.declaredCardAmount
      ? shift.declaredCardAmount.toString()
      : null,
    cardDifference: shift.cardDifference ? shift.cardDifference.toString() : null,
    declaredAppAmount: shift.declaredAppAmount
      ? shift.declaredAppAmount.toString()
      : null,
    appDifference: shift.appDifference ? shift.appDifference.toString() : null,
    totalDeclaredAmount: shift.totalDeclaredAmount
      ? shift.totalDeclaredAmount.toString()
      : null,
    totalDifference: shift.totalDifference
      ? shift.totalDifference.toString()
      : null,
    discrepancyReason: shift.discrepancyReason,
    authorizedById: shift.authorizedById,
    authorizedBySnapshotName: shift.authorizedBySnapshotName,
    authorizedByRole: shift.authorizedByRole,
    denominationBreakdown: shift.denominationBreakdown,
    paymentBreakdown: shift.paymentBreakdown,
    totalPaymentCommission: shift.totalPaymentCommission
      ? shift.totalPaymentCommission.toString()
      : null,
    netSales: shift.netSales ? shift.netSales.toString() : null,
    status: shift.status,
    closeType: shift.closeType,
    notes: shift.notes,
    cashierId: shift.cashierId,
    cashRegisterSnapshotName: shift.cashRegisterSnapshotName,
    cashierSnapshotName: shift.cashierSnapshotName,
    createdAt: shift.createdAt.toISOString(),
    updatedAt: shift.updatedAt.toISOString(),
  };
}

function serializeCorrelativoRow(c) {
  return {
    id: c.id,
    documentType: c.documentType,
    resolutionNumber: c.resolutionNumber,
    prefix: c.prefix,
    startNumber: c.startNumber,
    endNumber: c.endNumber,
    currentNumber: c.currentNumber,
    issueDate: c.issueDate.toISOString(),
    expirationDate: c.expirationDate.toISOString(),
    status: c.status,
    createdAt: c.createdAt.toISOString(),
  };
}

const NON_REPLICATED_CONFIG_IDS = new Set([
  "backup_config",
  "backup_runtime_status",
  "access_control_baseline_v2",
]);

async function enqueueConsistentHistorySnapshot(prisma, { sinceDate, originId, generation }) {
  return prisma.$transaction(
    async (tx) => {
      const [
        kitchens,
        accessRoles,
        users,
        categories,
        products,
        mesas,
        appConfigs,
        discounts,
        happyHours,
        coupons,
        certificates,
        correlativos,
        customers,
        shifts,
        expenses,
        orders,
      ] = await Promise.all([
        tx.kitchen.findMany({ orderBy: { createdAt: "asc" } }),
        tx.accessRole.findMany({
          include: { permissions: { include: { permission: true } } },
          orderBy: { code: "asc" },
        }),
        // Sin passwordHash ni PIN: el emisor los agrega al enviar, no se guardan en la cola
        tx.user.findMany({
          select: {
            id: true,
            username: true,
            email: true,
            firstName: true,
            lastName: true,
            role: true,
            isActive: true,
            themePreference: true,
            workDays: true,
            createdAt: true,
            updatedAt: true,
            accessRole: { select: { code: true } },
            extraDays: { select: { date: true, notes: true } },
            waiterZoneAssignments: { select: { day: true, floor: true } },
            kitchenAssignments: { select: { kitchenId: true, dayOfWeek: true } },
          },
          orderBy: { username: "asc" },
        }),
        tx.category.findMany({
          include: {
            extras: {
              orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
              include: { prices: { orderBy: { size: "asc" } } },
            },
          },
          orderBy: { createdAt: "asc" },
        }),
        tx.product.findMany({
          include: {
            prices: { orderBy: { size: "asc" } },
            comboGroups: { include: { options: true } },
          },
          orderBy: [{ isCombo: "asc" }, { createdAt: "asc" }],
        }),
        tx.mesa.findMany({ orderBy: [{ floor: "asc" }, { number: "asc" }] }),
        tx.appConfig.findMany({ orderBy: { id: "asc" } }),
        tx.discountPromotion.findMany({
          include: { products: true, categories: true },
          orderBy: { id: "asc" },
        }),
        tx.happyHourPromotion.findMany({
          include: { products: true, categories: true },
          orderBy: { id: "asc" },
        }),
        tx.cupon.findMany({ orderBy: { id: "asc" } }),
        tx.certificado.findMany({
          include: { items: true },
          orderBy: { id: "asc" },
        }),
        tx.correlativo.findMany({ orderBy: { createdAt: "asc" } }),
        tx.customer.findMany({
          include: { phones: true, addresses: true },
          orderBy: { createdAt: "asc" },
        }),
        tx.shift.findMany({
          where: {
            OR: [{ startTime: { gte: sinceDate } }, { status: "OPEN" }],
          },
          orderBy: { startTime: "asc" },
        }),
        tx.cashExpense.findMany({
          where: { createdAt: { gte: sinceDate } },
          include: { shift: true },
          orderBy: { createdAt: "asc" },
        }),
        tx.order.findMany({
          where: {
            OR: [
              { timestamp: { gte: sinceDate } },
              { paidAt: { gte: sinceDate } },
              { status: { notIn: ["PAID", "CANCELLED"] } },
            ],
          },
          include: {
            items: {
              include: { extras: { orderBy: { id: "asc" } } },
              orderBy: { id: "asc" },
            },
            payments: { orderBy: { id: "asc" } },
            linkedTables: { orderBy: { tableId: "asc" } },
            shift: true,
            invoiceCorrelativo: true,
            customer: {
              select: {
                id: true,
                name: true,
                phone: true,
                createdAt: true,
                updatedAt: true,
              },
            },
            cupon: { select: { code: true } },
            discount: { select: { syncId: true } },
            happyHour: { select: { syncId: true } },
          },
          orderBy: [{ timestamp: "asc" }, { createdAt: "asc" }],
        }),
      ]);

      const outboxRows = [];

      for (const k of kitchens) {
        outboxRows.push({
          id: buildDeterministicInitialEventId(originId, generation, "KITCHEN", k.id, k.updatedAt),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "KITCHEN",
          entityId: k.id,
          operation: "UPSERT",
          entityVersionAt: k.updatedAt,
          businessDate: toManaguaBusinessDate(k.updatedAt),
          payload: {
            id: k.id,
            name: k.name,
            isActive: k.isActive,
            createdAt: k.createdAt.toISOString(),
            updatedAt: k.updatedAt.toISOString(),
          },
        });
      }

      for (const role of accessRoles) {
        outboxRows.push({
          id: buildDeterministicInitialEventId(originId, generation, "ACCESS_ROLE", role.code, role.updatedAt),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "ACCESS_ROLE",
          entityId: role.code,
          operation: "UPSERT",
          entityVersionAt: role.updatedAt,
          businessDate: toManaguaBusinessDate(role.updatedAt),
          payload: {
            code: role.code,
            name: role.name,
            description: role.description,
            baseRole: role.baseRole,
            isSystem: role.isSystem,
            isActive: role.isActive,
            permissionCodes: role.permissions.map((entry) => entry.permission.code),
          },
        });
      }

      for (const user of users) {
        outboxRows.push({
          id: buildDeterministicInitialEventId(originId, generation, "USER", user.id, user.updatedAt),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "USER",
          entityId: user.id,
          operation: "UPSERT",
          entityVersionAt: user.updatedAt,
          businessDate: toManaguaBusinessDate(user.updatedAt),
          payload: {
            id: user.id,
            username: user.username,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            role: user.role,
            accessRoleCode: user.accessRole?.code ?? null,
            isActive: user.isActive,
            themePreference: user.themePreference,
            workDays: user.workDays,
            createdAt: user.createdAt.toISOString(),
            extraDays: user.extraDays.map((extra) => ({
              date: extra.date.toISOString(),
              notes: extra.notes,
            })),
            waiterZones: user.waiterZoneAssignments,
            kitchenAssignments: user.kitchenAssignments,
          },
        });
      }

      for (const cat of categories) {
        outboxRows.push({
          id: buildDeterministicInitialEventId(originId, generation, "CATEGORY", cat.id, cat.updatedAt),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "CATEGORY",
          entityId: cat.id,
          operation: "UPSERT",
          entityVersionAt: cat.updatedAt,
          businessDate: toManaguaBusinessDate(cat.updatedAt),
          payload: {
            id: cat.id,
            label: cat.label,
            icon: cat.icon,
            kitchenId: cat.kitchenId,
            requiresPreparation: cat.requiresPreparation,
            createdAt: cat.createdAt.toISOString(),
            updatedAt: cat.updatedAt.toISOString(),
            deletedAt: cat.deletedAt ? cat.deletedAt.toISOString() : null,
            extras: (cat.extras ?? []).map((ex) => ({
              id: ex.id,
              name: ex.name,
              isActive: ex.isActive,
              sortOrder: ex.sortOrder,
              createdAt: ex.createdAt.toISOString(),
              updatedAt: ex.updatedAt.toISOString(),
              prices: (ex.prices ?? []).map((p) => ({
                id: p.id,
                size: p.size,
                price: p.price.toString(),
              })),
            })),
          },
        });
      }

      for (const prod of products) {
        outboxRows.push({
          id: buildDeterministicInitialEventId(originId, generation, "PRODUCT", prod.id, prod.updatedAt),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "PRODUCT",
          entityId: prod.id,
          operation: "UPSERT",
          entityVersionAt: prod.updatedAt,
          businessDate: toManaguaBusinessDate(prod.updatedAt),
          payload: {
            id: prod.id,
            categoryId: prod.categoryId,
            name: prod.name,
            description: prod.description,
            hasMultipleSizes: prod.hasMultipleSizes,
            isCombo: prod.isCombo,
            comboPrice: prod.comboPrice ? prod.comboPrice.toString() : null,
            isActive: prod.isActive,
            createdAt: prod.createdAt.toISOString(),
            updatedAt: prod.updatedAt.toISOString(),
            deletedAt: prod.deletedAt ? prod.deletedAt.toISOString() : null,
            prices: (prod.prices ?? []).map((p) => ({
              id: p.id,
              size: p.size,
              price: p.price.toString(),
            })),
            comboGroups: (prod.comboGroups ?? []).map((g) => ({
              id: g.id,
              name: g.name,
              requiredCount: g.requiredCount,
              createdAt: g.createdAt.toISOString(),
              updatedAt: g.updatedAt.toISOString(),
              options: (g.options ?? []).map((o) => ({
                id: o.id,
                itemProductId: o.itemProductId,
                size: o.size,
                extraPrice: o.extraPrice.toString(),
                createdAt: o.createdAt.toISOString(),
                updatedAt: o.updatedAt.toISOString(),
              })),
            })),
          },
        });
      }

      for (const m of mesas) {
        outboxRows.push({
          id: buildDeterministicInitialEventId(originId, generation, "MESA", m.id, m.updatedAt),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "MESA",
          entityId: m.id,
          operation: "UPSERT",
          entityVersionAt: m.updatedAt,
          businessDate: toManaguaBusinessDate(m.updatedAt),
          payload: {
            id: m.id,
            floor: m.floor,
            number: m.number,
            estado: m.estado,
            isActive: m.isActive,
            reservationName: m.reservationName,
            reservationAmount: m.reservationAmount ? m.reservationAmount.toString() : null,
            reservationTime: m.reservationTime ? m.reservationTime.toISOString() : null,
            expirationTime: m.expirationTime ? m.expirationTime.toISOString() : null,
            createdAt: m.createdAt.toISOString(),
            updatedAt: m.updatedAt.toISOString(),
          },
        });
      }

      for (const cfg of appConfigs) {
        if (NON_REPLICATED_CONFIG_IDS.has(cfg.id)) continue;
        outboxRows.push({
          id: buildDeterministicInitialEventId(originId, generation, "APP_CONFIG", cfg.id, cfg.updatedAt),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "APP_CONFIG",
          entityId: cfg.id,
          operation: "UPSERT",
          entityVersionAt: cfg.updatedAt,
          businessDate: toManaguaBusinessDate(cfg.updatedAt),
          payload: {
            id: cfg.id,
            data: cfg.data,
            createdAt: cfg.createdAt.toISOString(),
            updatedAt: cfg.updatedAt.toISOString(),
          },
        });
      }

      for (const d of discounts) {
        const entityId = `DISCOUNT:${d.syncId}`;
        outboxRows.push({
          id: buildDeterministicInitialEventId(originId, generation, "PROMOTION", entityId, d.updatedAt),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "PROMOTION",
          entityId,
          operation: "UPSERT",
          entityVersionAt: d.updatedAt,
          businessDate: toManaguaBusinessDate(d.updatedAt),
          payload: {
            kind: "DISCOUNT",
            syncKey: d.syncId,
            name: d.name,
            status: d.status,
            discountType: d.discountType,
            discountValue: d.discountValue.toString(),
            productIds: (d.products ?? []).map((p) => p.productId),
            categoryIds: (d.categories ?? []).map((c) => c.categoryId),
            createdAt: d.createdAt.toISOString(),
            updatedAt: d.updatedAt.toISOString(),
            deletedAt: d.deletedAt ? d.deletedAt.toISOString() : null,
          },
        });
      }

      for (const hh of happyHours) {
        const entityId = `HAPPY_HOUR:${hh.syncId}`;
        outboxRows.push({
          id: buildDeterministicInitialEventId(originId, generation, "PROMOTION", entityId, hh.updatedAt),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "PROMOTION",
          entityId,
          operation: "UPSERT",
          entityVersionAt: hh.updatedAt,
          businessDate: toManaguaBusinessDate(hh.updatedAt),
          payload: {
            kind: "HAPPY_HOUR",
            syncKey: hh.syncId,
            name: hh.name,
            status: hh.status,
            promotionType: hh.promotionType,
            promotionValue: hh.promotionValue ? hh.promotionValue.toString() : null,
            appliesTo: hh.appliesTo,
            startMinutes: hh.startMinutes,
            endMinutes: hh.endMinutes,
            daysOfWeek: hh.daysOfWeek,
            productIds: (hh.products ?? []).map((p) => p.productId),
            categoryIds: (hh.categories ?? []).map((c) => c.categoryId),
            createdAt: hh.createdAt.toISOString(),
            updatedAt: hh.updatedAt.toISOString(),
            deletedAt: hh.deletedAt ? hh.deletedAt.toISOString() : null,
          },
        });
      }

      for (const cp of coupons) {
        const entityId = `COUPON:${cp.code}`;
        outboxRows.push({
          id: buildDeterministicInitialEventId(originId, generation, "PROMOTION", entityId, cp.updatedAt),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "PROMOTION",
          entityId,
          operation: "UPSERT",
          entityVersionAt: cp.updatedAt,
          businessDate: toManaguaBusinessDate(cp.updatedAt),
          payload: {
            kind: "COUPON",
            syncKey: cp.code,
            code: cp.code,
            discountType: cp.discountType,
            discountValue: cp.discountValue.toString(),
            maxUses: cp.maxUses,
            currentUses: cp.currentUses,
            manualStatus: cp.manualStatus,
            expiresDate: cp.expiresDate ? cp.expiresDate.toISOString() : null,
            createdAt: cp.createdAt.toISOString(),
            updatedAt: cp.updatedAt.toISOString(),
            deletedAt: cp.deletedAt ? cp.deletedAt.toISOString() : null,
          },
        });
      }

      for (const cert of certificates) {
        const entityId = `CERTIFICATE:${cert.serial}`;
        outboxRows.push({
          id: buildDeterministicInitialEventId(originId, generation, "PROMOTION", entityId, cert.updatedAt),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "PROMOTION",
          entityId,
          operation: "UPSERT",
          entityVersionAt: cert.updatedAt,
          businessDate: toManaguaBusinessDate(cert.updatedAt),
          payload: {
            kind: "CERTIFICATE",
            syncKey: cert.serial,
            serial: cert.serial,
            origin: cert.origin,
            description: cert.description,
            certificateStatus: cert.status,
            amount: cert.amount ? cert.amount.toString() : null,
            issueDate: cert.issueDate.toISOString(),
            redeemedAt: cert.redeemedAt ? cert.redeemedAt.toISOString() : null,
            redeemedOrderId: cert.redeemedOrderId,
            certificateItems: (cert.items ?? []).map((it) => ({
              productId: it.productId,
              quantity: it.quantity,
            })),
            createdAt: cert.createdAt.toISOString(),
            updatedAt: cert.updatedAt.toISOString(),
            deletedAt: cert.deletedAt ? cert.deletedAt.toISOString() : null,
          },
        });
      }

      for (const c of correlativos) {
        outboxRows.push({
          id: buildDeterministicInitialEventId(
            originId,
            generation,
            "CORRELATIVO",
            c.id,
            c.createdAt,
          ),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "CORRELATIVO",
          entityId: c.id,
          operation: "UPSERT",
          entityVersionAt: c.createdAt,
          businessDate: toManaguaBusinessDate(c.createdAt),
          payload: serializeCorrelativoRow(c),
        });
      }

      for (const c of customers) {
        const contact = (item) => ({
          id: item.id,
          isDefault: item.isDefault,
          lastUsed: item.lastUsed.toISOString(),
          createdAt: item.createdAt.toISOString(),
        });
        outboxRows.push({
          id: buildDeterministicInitialEventId(originId, generation, "CUSTOMER", c.id, c.updatedAt),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "CUSTOMER",
          entityId: c.id,
          operation: "UPSERT",
          entityVersionAt: c.updatedAt,
          businessDate: toManaguaBusinessDate(c.updatedAt),
          payload: {
            id: c.id,
            name: c.name,
            phone: c.phone,
            createdAt: c.createdAt.toISOString(),
            updatedAt: c.updatedAt.toISOString(),
            phones: c.phones.map((p) => ({ ...contact(p), phone: p.phone })),
            addresses: c.addresses.map((a) => ({ ...contact(a), address: a.address })),
          },
        });
      }

      for (const s of shifts) {
        outboxRows.push({
          id: buildDeterministicInitialEventId(
            originId,
            generation,
            "SHIFT",
            s.id,
            s.updatedAt,
          ),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "SHIFT",
          entityId: s.id,
          operation: s.status === "CLOSED" ? "CLOSE" : "UPSERT",
          entityVersionAt: s.updatedAt,
          businessDate: toManaguaBusinessDate(s.endTime ?? s.startTime),
          payload: serializeShiftRow(s),
        });
      }

      for (const exp of expenses) {
        outboxRows.push({
          id: buildDeterministicInitialEventId(
            originId,
            generation,
            "CASH_EXPENSE",
            exp.id,
            exp.updatedAt,
          ),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "CASH_EXPENSE",
          entityId: exp.id,
          operation: "UPSERT",
          entityVersionAt: exp.updatedAt,
          businessDate: toManaguaBusinessDate(exp.createdAt),
          payload: {
            id: exp.id,
            shiftId: exp.shiftId,
            amount: exp.amount.toString(),
            category: exp.category,
            reason: exp.reason,
            voucherNumber: exp.voucherNumber,
            notes: exp.notes,
            cashierId: exp.cashierId,
            cashierSnapshotName: exp.cashierSnapshotName,
            createdAt: exp.createdAt.toISOString(),
            updatedAt: exp.updatedAt.toISOString(),
            shiftSnapshot: exp.shift ? serializeShiftRow(exp.shift) : null,
          },
        });
      }

      for (const row of orders) {
        const op =
          row.status === "CANCELLED"
            ? "CANCEL"
            : row.status === "PAID"
              ? "FINALIZE"
              : "UPSERT";
        outboxRows.push({
          id: buildDeterministicInitialEventId(
            originId,
            generation,
            "ORDER",
            row.id,
            row.updatedAt,
          ),
          originId,
          generation,
          schemaVersion: 1,
          entityType: "ORDER",
          entityId: row.id,
          operation: op,
          entityVersionAt: row.updatedAt,
          businessDate: toManaguaBusinessDate(row.paidAt ?? row.timestamp),
          payload: {
            id: row.id,
            subTotal: row.subTotal ? row.subTotal.toString() : null,
            discountAmount: row.discountAmount
              ? row.discountAmount.toString()
              : null,
            taxAmount: row.taxAmount ? row.taxAmount.toString() : null,
            total: row.total.toString(),
            status: row.status,
            timestamp: row.timestamp.toISOString(),
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
            paidAt: row.paidAt ? row.paidAt.toISOString() : null,
            orderType: row.orderType,
            isSentToKitchen: row.isSentToKitchen,
            customerTendered: row.customerTendered
              ? row.customerTendered.toString()
              : null,
            deliveryChange: row.deliveryChange
              ? row.deliveryChange.toString()
              : null,
            kitchenReadyAt: row.kitchenReadyAt
              ? row.kitchenReadyAt.toISOString()
              : null,
            deliveryStartedAt: row.deliveryStartedAt
              ? row.deliveryStartedAt.toISOString()
              : null,
            deliveredAt: row.deliveredAt
              ? row.deliveredAt.toISOString()
              : null,
            deliverySlaAlertedAt: row.deliverySlaAlertedAt
              ? row.deliverySlaAlertedAt.toISOString()
              : null,
            cashierId: row.cashierId,
            cashierSnapshotName: row.cashierSnapshotName,
            waiterId: row.waiterId,
            waiterSnapshotName: row.waiterSnapshotName,
            driverId: row.driverId,
            customerId: row.customerId,
            customerSnapshotName: row.customerSnapshotName,
            customerPhoneSnapshot: row.customerPhoneSnapshot,
            customerRucSnapshot: row.customerRucSnapshot,
            customerAddress: row.customerAddress,
            shiftId: row.shiftId,
            parentOrderId: row.parentOrderId,
            splitAccountName: row.splitAccountName,
            splitMode: row.splitMode,
            couponConsumptionRecorded: row.couponConsumptionRecorded,
            pendingCertificateSerials: row.pendingCertificateSerials,
            cuponCode: row.cupon?.code ?? null,
            discountSyncId: row.discount?.syncId ?? null,
            happyHourSyncId: row.happyHour?.syncId ?? null,
            invoiceCorrelativoId: row.invoiceCorrelativoId,
            invoiceDocumentType: row.invoiceDocumentType,
            invoiceResolutionNumber: row.invoiceResolutionNumber,
            invoicePrefix: row.invoicePrefix,
            invoiceIssuedNumber: row.invoiceIssuedNumber,
            invoiceNumber: row.invoiceNumber,
            invoiceIssuedAt: row.invoiceIssuedAt
              ? row.invoiceIssuedAt.toISOString()
              : null,
            cancelReason: row.cancelReason,
            cancellationReasonId: row.cancellationReasonId,
            cancellationReasonLabel: row.cancellationReasonLabel,
            cancellationCategory: row.cancellationCategory,
            cancellationCountsAsWaste: row.cancellationCountsAsWaste,
            cancellationWasPrepared: row.cancellationWasPrepared,
            cancellationRequiresSupervisor: row.cancellationRequiresSupervisor,
            cancellationLossAmount: row.cancellationLossAmount
              ? row.cancellationLossAmount.toString()
              : null,
            cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : null,
            cancelledById: row.cancelledById,
            linkedTableIds: row.linkedTables.map((t) => t.tableId),
            items: row.items.map((item) => ({
              syncId: item.syncId,
              productId: item.productId,
              name: item.name,
              price: item.price.toString(),
              size: item.size,
              quantity: item.quantity,
              note: item.note,
              kitchenModifiers: item.kitchenModifiers,
              giftQuantity: item.giftQuantity,
              giftReason: item.giftReason,
              splitTransferredFromParent:
                item.splitTransferredFromParent ?? null,
              isSentToKitchen: item.isSentToKitchen,
              sentAt: item.sentAt ? item.sentAt.toISOString() : null,
              kitchenStatus: item.kitchenStatus,
              requiresPreparation: item.requiresPreparation,
              kitchenId: item.kitchenId,
              isCombo: item.isCombo,
              comboSelections: item.comboSelections,
              createdAt: item.createdAt.toISOString(),
              updatedAt: item.updatedAt.toISOString(),
              extras: item.extras.map((extra) => ({
                syncId: extra.syncId,
                name: extra.name,
                price: extra.price.toString(),
              })),
            })),
            payments: row.payments.map((payment) => ({
              syncId: payment.syncId,
              method: payment.method,
              amount: payment.amount.toString(),
              reference: payment.reference,
              methodConfigId: payment.methodConfigId,
              methodSnapshotName: payment.methodSnapshotName,
              methodType: payment.methodType,
              currency: payment.currency,
              originalAmount: payment.originalAmount
                ? payment.originalAmount.toString()
                : null,
              exchangeRate: payment.exchangeRate
                ? payment.exchangeRate.toString()
                : null,
              commissionRate: payment.commissionRate
                ? payment.commissionRate.toString()
                : null,
              commissionAmount: payment.commissionAmount
                ? payment.commissionAmount.toString()
                : null,
              cashierId: payment.cashierId,
              cashierSnapshotName: payment.cashierSnapshotName,
              createdAt: payment.createdAt.toISOString(),
            })),
            shiftSnapshot: row.shift ? serializeShiftRow(row.shift) : null,
            correlativoSnapshot: row.invoiceCorrelativo
              ? serializeCorrelativoRow(row.invoiceCorrelativo)
              : null,
            customerSnapshot: row.customer
              ? {
                  id: row.customer.id,
                  name: row.customer.name,
                  phone: row.customer.phone,
                  createdAt: row.customer.createdAt.toISOString(),
                  updatedAt: row.customer.updatedAt.toISOString(),
                }
              : null,
          },
        });
      }

      let inserted = 0;
      const chunkSize = 200;
      for (let i = 0; i < outboxRows.length; i += chunkSize) {
        const chunk = outboxRows.slice(i, i + chunkSize);
        const res = await tx.syncOutboxEvent.createMany({
          data: chunk,
          skipDuplicates: true,
        });
        inserted += res.count;
      }

      return {
        scanned: {
          kitchens: kitchens.length,
          accessRoles: accessRoles.length,
          users: users.length,
          categories: categories.length,
          products: products.length,
          mesas: mesas.length,
          appConfigs: appConfigs.length,
          promotions:
            discounts.length +
            happyHours.length +
            coupons.length +
            certificates.length,
          correlativos: correlativos.length,
          customers: customers.length,
          shifts: shifts.length,
          expenses: expenses.length,
          orders: orders.length,
        },
        enqueuedCount: inserted,
      };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: 120_000,
    },
  );
}

async function fetchSummaryFromDb(dbUrl, sinceDate, untilDate) {
  const client = new PrismaClient({
    datasources: { db: { url: dbUrl } },
  });
  try {
    const [orders, shifts] = await client.$transaction(
      async (tx) =>
        Promise.all([
          tx.order.findMany({
            where: {
              OR: [
                { timestamp: { gte: sinceDate, lte: untilDate } },
                { paidAt: { gte: sinceDate, lte: untilDate } },
              ],
            },
            select: {
              id: true,
              status: true,
              total: true,
              timestamp: true,
              paidAt: true,
              invoiceNumber: true,
              payments: {
                select: {
                  currency: true,
                  amount: true,
                  originalAmount: true,
                },
              },
              _count: { select: { splitOrders: true } },
            },
          }),
          tx.shift.findMany({
            where: { startTime: { gte: sinceDate, lte: untilDate } },
            select: { id: true, status: true },
          }),
        ]),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const mappedOrders = orders.map((o) => ({
      ...o,
      total: Number(o.total),
      splitChildrenCount: o._count.splitOrders,
      payments: o.payments.map((p) => ({
        currency: p.currency,
        amount: Number(p.amount),
        originalAmount:
          p.originalAmount !== null ? Number(p.originalAmount) : null,
      })),
    }));

    return aggregateCommercialRecordsForComparison(mappedOrders, shifts);
  } finally {
    await client.$disconnect();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    console.log(
      "Uso:\n" +
        "  1) Encolar carga inicial consistente (12 meses por defecto):\n" +
        "     node scripts/sync-initial-load-and-verify.mjs --enqueue-initial [--months 12]\n" +
        "  2) Conciliar conteos y totales entre local y Heroku por día comercial (Managua), moneda y estado:\n" +
        "     node scripts/sync-initial-load-and-verify.mjs --verify --remote-db-url <HEROKU_DATABASE_URL> [--months 12]",
    );
    return;
  }

  const monthsIdx = args.indexOf("--months");
  const months =
    monthsIdx !== -1 && args[monthsIdx + 1]
      ? Math.max(1, Number.parseInt(args[monthsIdx + 1], 10))
      : 12;
  const now = new Date();
  const sinceDate = new Date(now);
  sinceDate.setUTCMonth(sinceDate.getUTCMonth() - months);

  if (args.includes("--enqueue-initial")) {
    const prisma = new PrismaClient();
    try {
      const originId = (process.env.SYNC_ORIGIN_ID || "local-primary").trim();
      const generation = Number.parseInt(
        process.env.SYNC_GENERATION || "1",
        10,
      );
      const result = await enqueueConsistentHistorySnapshot(prisma, {
        sinceDate,
        originId,
        generation,
      });
      console.log("=== Carga inicial consistente encolada en SyncOutboxEvent ===");
      console.log(
        `Ventana desde: ${sinceDate.toISOString()} (${months} meses) | Origen: ${originId}@g${generation}`,
      );
      console.log(
        `Escaneados -> Correlativos: ${result.scanned.correlativos}, Turnos: ${result.scanned.shifts}, Gastos: ${result.scanned.expenses}, Pedidos: ${result.scanned.orders}, Usuarios: ${result.scanned.users}, Roles: ${result.scanned.accessRoles}, Clientes: ${result.scanned.customers}`,
      );
      console.log(`Eventos nuevos insertados en cola: ${result.enqueuedCount}`);
    } finally {
      await prisma.$disconnect();
    }
  }

  if (args.includes("--verify")) {
    const localDbUrl = process.env.DATABASE_URL;
    const remoteIdx = args.indexOf("--remote-db-url");
    const remoteDbUrl =
      remoteIdx !== -1 && args[remoteIdx + 1]
        ? args[remoteIdx + 1]
        : process.env.REMOTE_DATABASE_URL;

    if (!localDbUrl || !remoteDbUrl) {
      throw new Error(
        "Para --verify define DATABASE_URL (local) y pasa --remote-db-url (o REMOTE_DATABASE_URL).",
      );
    }

    const [localSummary, remoteSummary] = await Promise.all([
      fetchSummaryFromDb(localDbUrl, sinceDate, now),
      fetchSummaryFromDb(remoteDbUrl, sinceDate, now),
    ]);
    const comparison = compareCommercialSummaries(localSummary, remoteSummary);

    console.log("=== Conciliación Local vs Heroku (America/Managua) ===");
    console.log("Totales Local :", JSON.stringify(localSummary.totals));
    console.log("Totales Heroku:", JSON.stringify(remoteSummary.totals));

    if (!comparison.matches) {
      console.error(
        `Se detectaron ${comparison.discrepancies.length} discrepancias:`,
      );
      for (const d of comparison.discrepancies) {
        console.error(
          `  [${d.businessDate}] ${d.field}: local=${JSON.stringify(d.local)} vs remoto=${JSON.stringify(d.remote)}`,
        );
      }
      process.exitCode = 1;
      return;
    }

    console.log(
      "CONCILIACIÓN EXITOSA: coinciden pedidos, facturas, anulaciones, turnos y totales por día comercial y moneda.",
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
