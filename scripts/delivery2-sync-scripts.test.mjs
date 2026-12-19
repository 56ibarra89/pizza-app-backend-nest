import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateCommercialRecordsForComparison,
  buildDeterministicInitialEventId,
  compareCommercialSummaries,
  toManaguaBusinessDate,
} from "./sync-initial-load-and-verify.mjs";

test("toManaguaBusinessDate clasifica ventas alrededor de medianoche según America/Managua (UTC-6)", () => {
  // 2026-12-07 02:30 UTC corresponde a las 20:30 del 2026-12-06 en Managua
  assert.equal(
    toManaguaBusinessDate("2026-12-07T02:30:00.000Z"),
    "2026-12-06",
  );
  // 2026-12-07 06:05 UTC corresponde a las 00:05 del 2026-12-07 en Managua
  assert.equal(
    toManaguaBusinessDate("2026-12-07T06:05:00.000Z"),
    "2026-12-07",
  );
});

test("aggregateCommercialRecordsForComparison y compareCommercialSummaries concilian monedas, anulaciones y cuentas divididas", () => {
  const sampleOrders = [
    // Orden padre de cuenta dividida sin factura propia -> debe excluirse del conteo comercial duplicado
    {
      id: "ord-split-parent",
      status: "PAID",
      total: 0,
      timestamp: new Date("2026-12-07T01:00:00.000Z"),
      paidAt: new Date("2026-12-07T01:30:00.000Z"),
      invoiceNumber: null,
      splitChildrenCount: 2,
      payments: [],
    },
    // Venta pagada con efectivo mixto NIO + USD a las 21:00 de Managua (03:00 UTC del día siguiente)
    {
      id: "ord-paid-1",
      status: "PAID",
      total: 690,
      timestamp: new Date("2026-12-07T02:50:00.000Z"),
      paidAt: new Date("2026-12-07T03:00:00.000Z"),
      invoiceNumber: "FAC-202612-000001",
      splitChildrenCount: 0,
      payments: [
        { currency: "NIO", amount: 325, originalAmount: 325 },
        { currency: "USD", amount: 365, originalAmount: 10 },
      ],
    },
    // Factura anulada el mismo día comercial de Managua
    {
      id: "ord-void-1",
      status: "CANCELLED",
      total: 230,
      timestamp: new Date("2026-12-07T04:00:00.000Z"),
      paidAt: new Date("2026-12-07T04:05:00.000Z"),
      invoiceNumber: "FAC-202612-000002",
      splitChildrenCount: 0,
      payments: [],
    },
  ];
  const sampleShifts = [{ id: "sh-1", status: "CLOSED" }];

  const localSummary = aggregateCommercialRecordsForComparison(
    sampleOrders,
    sampleShifts,
  );
  assert.equal(localSummary.days.length, 1);
  assert.equal(localSummary.days[0].businessDate, "2026-12-06");
  assert.equal(localSummary.totals.ordersCount, 2);
  assert.equal(localSummary.totals.invoicesIssuedCount, 2);
  assert.equal(localSummary.totals.cancelledInvoicesCount, 1);
  assert.equal(localSummary.totals.paidOrdersTotalNio, 690);
  assert.equal(localSummary.days[0].paymentsByCurrency.USD.originalAmount, 10);

  const exactMatch = compareCommercialSummaries(localSummary, structuredClone(localSummary));
  assert.equal(exactMatch.matches, true);
  assert.deepEqual(exactMatch.discrepancies, []);

  // Simular discrepancia en pagos USD en remoto
  const driftedRemote = structuredClone(localSummary);
  driftedRemote.days[0].paymentsByCurrency.USD.originalAmount = 9.5;
  const mismatch = compareCommercialSummaries(localSummary, driftedRemote);
  assert.equal(mismatch.matches, false);
  assert.equal(mismatch.discrepancies[0].field, "currency:USD");

  const detId = buildDeterministicInitialEventId(
    "local-primary",
    1,
    "ORDER",
    "ord-paid-1",
    new Date("2026-12-07T03:00:00.000Z"),
  );
  assert.match(detId, /^init:local-primary:g1:ORDER:ord-paid-1:\d+$/);
});
