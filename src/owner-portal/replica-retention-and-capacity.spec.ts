import { ForbiddenException } from '@nestjs/common';
import { OrderStatus } from '@prisma/client';
import {
  buildInvoicePdf,
  decodePdfWinAnsiTextLines,
} from './pdf/invoice-pdf.builder';
import {
  evaluatePostgresCapacityThresholds,
  projectTwelveMonthPostgresFootprint,
} from './services/capacity-telemetry.service';
import {
  computeManaguaRetentionCutoff,
  computeOrderRetentionGoverningDate,
  evaluateOrderRetentionCandidates,
  ReplicaRetentionService,
  type OrderRetentionSnapshot,
} from './services/replica-retention.service';

describe('Replica 12-Month Retention, Capacity Thresholds & On-Demand Invoice PDF', () => {
  it('calcula el corte móvil de 12 meses en America/Managua respetando fines de mes bisiestos', () => {
    const cutoffNormal = computeManaguaRetentionCutoff(
      new Date('2026-12-07T19:30:00.000Z'),
      12,
    );
    expect(cutoffNormal.referenceManaguaYmd).toBe('2026-12-07');
    expect(cutoffNormal.cutoffManaguaYmd).toBe('2025-12-07');
    // 2025-12-07 00:00:00 -06:00 === 2025-12-07T06:00:00.000Z
    expect(cutoffNormal.cutoffStartUtc.toISOString()).toBe(
      '2025-12-07T06:00:00.000Z',
    );

    const cutoffLeap = computeManaguaRetentionCutoff(
      new Date('2024-02-29T18:00:00.000Z'),
      12,
    );
    expect(cutoffLeap.cutoffManaguaYmd).toBe('2023-02-28');
  });

  it('conserva pedidos abiertos, pagos posteriores, anulaciones cercanas al límite, cuentas divididas activas y pendientes de outbox', () => {
    const cutoff = new Date('2025-12-07T06:00:00.000Z');
    const orders: OrderRetentionSnapshot[] = [
      // 1. Elegible para poda: pagado hace 13 meses
      {
        id: 'old-paid',
        status: OrderStatus.PAID,
        timestamp: new Date('2025-11-01T18:00:00.000Z'),
        paidAt: new Date('2025-11-01T18:25:00.000Z'),
        cancelledAt: null,
        deliveredAt: null,
        parentOrderId: null,
        shiftId: 'shift-old',
        invoiceNumber: 'FAC-000100',
      },
      // 2. Pago posterior: abierto antes del límite, pero cobrado dentro de los 12 meses
      {
        id: 'deferred-payment',
        status: OrderStatus.PAID,
        timestamp: new Date('2025-12-06T22:00:00.000Z'),
        paidAt: new Date('2025-12-08T15:00:00.000Z'),
        cancelledAt: null,
        deliveredAt: null,
        parentOrderId: null,
        shiftId: null,
        invoiceNumber: 'FAC-000101',
      },
      // 3. Anulación cerca del límite: emitido hace >12 meses pero anulado dentro de los 12 meses
      {
        id: 'cancelled-near-boundary',
        status: OrderStatus.CANCELLED,
        timestamp: new Date('2025-12-05T20:00:00.000Z'),
        paidAt: new Date('2025-12-05T20:10:00.000Z'),
        cancelledAt: new Date('2025-12-07T14:00:00.000Z'),
        deliveredAt: null,
        parentOrderId: null,
        shiftId: null,
        invoiceNumber: 'FAC-000102',
      },
      // 4. Pedido abierto antiguo: NUNCA se poda
      {
        id: 'ancient-open',
        status: OrderStatus.PREPARING,
        timestamp: new Date('2025-09-10T18:00:00.000Z'),
        paidAt: null,
        cancelledAt: null,
        deliveredAt: null,
        parentOrderId: null,
        shiftId: null,
        invoiceNumber: null,
      },
      // 5. Antiguo pero con evento sin conciliar en outbox
      {
        id: 'old-unreconciled',
        status: OrderStatus.PAID,
        timestamp: new Date('2025-10-10T18:00:00.000Z'),
        paidAt: new Date('2025-10-10T18:15:00.000Z'),
        cancelledAt: null,
        deliveredAt: null,
        parentOrderId: null,
        shiftId: null,
        invoiceNumber: 'FAC-000090',
      },
      // 6. Familia split donde una subcuenta se cobró después del límite -> toda la familia se conserva
      {
        id: 'split-parent-mixed',
        status: OrderStatus.PAID,
        timestamp: new Date('2025-12-06T23:00:00.000Z'),
        paidAt: new Date('2025-12-06T23:30:00.000Z'),
        cancelledAt: null,
        deliveredAt: null,
        parentOrderId: null,
        shiftId: null,
        invoiceNumber: null,
      },
      {
        id: 'split-child-old',
        status: OrderStatus.PAID,
        timestamp: new Date('2025-12-06T23:10:00.000Z'),
        paidAt: new Date('2025-12-06T23:12:00.000Z'),
        cancelledAt: null,
        deliveredAt: null,
        parentOrderId: 'split-parent-mixed',
        shiftId: null,
        invoiceNumber: 'FAC-000103',
      },
      {
        id: 'split-child-recent',
        status: OrderStatus.PAID,
        timestamp: new Date('2025-12-06T23:50:00.000Z'),
        paidAt: new Date('2025-12-07T06:15:00.000Z'),
        cancelledAt: null,
        deliveredAt: null,
        parentOrderId: 'split-parent-mixed',
        shiftId: null,
        invoiceNumber: 'FAC-000104',
      },
      // 7. Familia split completamente antigua -> salen primero las hijas y luego el padre
      {
        id: 'split-parent-all-old',
        status: OrderStatus.PAID,
        timestamp: new Date('2025-10-01T18:00:00.000Z'),
        paidAt: new Date('2025-10-01T18:30:00.000Z'),
        cancelledAt: null,
        deliveredAt: null,
        parentOrderId: null,
        shiftId: null,
        invoiceNumber: null,
      },
      {
        id: 'split-child-all-old',
        status: OrderStatus.PAID,
        timestamp: new Date('2025-10-01T18:10:00.000Z'),
        paidAt: new Date('2025-10-01T18:15:00.000Z'),
        cancelledAt: null,
        deliveredAt: null,
        parentOrderId: 'split-parent-all-old',
        shiftId: null,
        invoiceNumber: 'FAC-000080',
      },
    ];

    expect(
      computeOrderRetentionGoverningDate(orders[2]).toISOString(),
    ).toBe('2025-12-07T14:00:00.000Z');

    const evaluated = evaluateOrderRetentionCandidates({
      orders,
      cutoffStartUtc: cutoff,
      unreconciledOrderIds: new Set(['old-unreconciled']),
    });

    expect(evaluated.preservedOpenOrdersCount).toBe(1);
    expect(evaluated.protectedByUnreconciledCount).toBe(1);
    expect(evaluated.protectedBySplitFamilyCount).toBe(2);
    expect(evaluated.prunableOrders.map((o) => o.id)).toEqual([
      'split-child-all-old',
      'split-parent-all-old',
      'old-paid',
    ]);
  });

  it('impide podar en el servidor local primario y poda por lotes únicamente en réplica de consulta', async () => {
    const localSyncConfig = {
      getRole: () => 'sender',
      getOperationalMode: () => 'local',
      getReplicaRetentionMonths: () => 12,
    };
    const localService = new ReplicaRetentionService(
      {} as never,
      localSyncConfig as never,
    );

    await expect(
      localService.runRetention({ dryRun: false }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    const deletedBatches: string[][] = [];
    const replicaPrisma = {
      order: {
        count: jest.fn().mockResolvedValue(2),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'ord-1',
            status: OrderStatus.PAID,
            timestamp: new Date('2025-05-01T18:00:00.000Z'),
            paidAt: new Date('2025-05-01T18:10:00.000Z'),
            cancelledAt: null,
            deliveredAt: null,
            parentOrderId: null,
            shiftId: null,
            invoiceNumber: 'FAC-1',
          },
          {
            id: 'ord-2',
            status: OrderStatus.CANCELLED,
            timestamp: new Date('2025-05-02T18:00:00.000Z'),
            paidAt: null,
            cancelledAt: new Date('2025-05-02T18:05:00.000Z'),
            deliveredAt: null,
            parentOrderId: null,
            shiftId: null,
            invoiceNumber: 'FAC-2',
          },
        ]),
        deleteMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) => {
          deletedBatches.push(where.id.in);
          return Promise.resolve({ count: where.id.in.length });
        }),
      },
      shift: {
        count: jest.fn().mockResolvedValue(1),
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      cashExpense: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      syncOutboxEvent: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      syncEntityVersion: {
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb(replicaPrisma),
      ),
    };

    const replicaService = new ReplicaRetentionService(
      replicaPrisma as never,
      {
        getRole: () => 'receiver',
        getOperationalMode: () => 'read_only_query',
        getReplicaRetentionMonths: () => 12,
      } as never,
    );

    const preview = await replicaService.runRetention({
      dryRun: true,
      now: new Date('2026-12-07T18:00:00.000Z'),
    });
    expect(preview.candidateOrdersCount).toBe(2);
    expect(preview.deletedOrdersCount).toBe(0);
    expect(deletedBatches).toEqual([]);

    const executed = await replicaService.runRetention({
      dryRun: false,
      batchSize: 10,
      maxBatches: 2,
      now: new Date('2026-12-07T18:00:00.000Z'),
    });
    expect(executed.deletedOrdersCount).toBe(2);
    expect(deletedBatches).toEqual([['ord-1', 'ord-2']]);
  });

  it('evalúa umbrales de 70 % y 85 % de PostgreSQL y proyecta 12 meses de operación', () => {
    expect(evaluatePostgresCapacityThresholds(210, 1024).alertLevel).toBe('OK');
    expect(evaluatePostgresCapacityThresholds(720, 1024).alertLevel).toBe(
      'WARNING_70',
    );
    expect(evaluatePostgresCapacityThresholds(880, 1024).alertLevel).toBe(
      'CRITICAL_85',
    );

    const projection = projectTwelveMonthPostgresFootprint({
      currentUsedBytes: Math.round(11.5 * 1024 * 1024),
      commercialTablesBytes: 0,
      observedOrdersCount: 0,
      planMaxMb: 1024,
      dailyOrdersAssumption: 100,
    });
    expect(projection.projectedOrders12MonthsAt100PerDay).toBe(36_500);
    expect(projection.projectedTotalMbAt100OrdersPerDay).toBeGreaterThan(150);
    expect(projection.projectedTotalMbAt100OrdersPerDay).toBeLessThan(400);
    expect(projection.projectedAlertLevelAt100OrdersPerDay).toBe('OK');
  });

  it('genera un PDF válido bajo demanda que conserva todos los campos de una factura de referencia y soporta anulaciones', () => {
    const referenceOrder = {
      id: '8f8c4a12-0001-4000-8000-000000000099',
      status: 'cancelled' as const,
      timestamp: new Date('2026-12-06T18:30:00.000Z'),
      paidAt: new Date('2026-12-06T18:45:00.000Z'),
      cancelledAt: new Date('2026-12-06T19:10:00.000Z'),
      cancellationReasonLabel: 'Error en método de pago digitado',
      subTotal: 680,
      discountAmount: 50,
      taxAmount: 94.5,
      total: 724.5,
      orderType: 'local' as const,
      linkedTables: ['M-04'],
      customerSnapshotName: 'María José Ñamendy',
      customerPhone: '8888-9999',
      cashierSnapshotName: 'Ana López',
      invoice: {
        correlativoId: 'corr-1',
        documentType: 'FACTURA' as const,
        resolutionNumber: 'DGI-RES-2026-09',
        prefix: 'FAC-',
        issuedNumber: 458,
        invoiceNumber: 'FAC-000458',
        issuedAt: new Date('2026-12-06T18:45:00.000Z'),
      },
      items: [
        {
          id: 1,
          productId: 'prod-1',
          name: 'Pizza Suprema Especial',
          size: 'Grande',
          price: 450,
          quantity: 1,
          giftQuantity: 0,
          extras: [{ name: 'Queso Mozzarella Extra', price: 60 }],
          note: 'Bien dorada',
        },
        {
          id: 2,
          productId: 'prod-2',
          name: 'Combo Familiar Navideño',
          size: 'Único',
          price: 230,
          quantity: 2,
          giftQuantity: 1,
          extras: [],
          isCombo: true,
          comboSelections: [
            {
              groupId: 'g1',
              groupName: 'Bebidas',
              productId: 'b1',
              productName: 'Gaseosa 2L',
              size: 'Único',
              quantity: 1,
            },
          ],
        },
      ],
      payments: [
        {
          id: 10,
          method: 'efectivo' as const,
          methodSnapshotName: 'Efectivo Dólares',
          currency: 'USD',
          originalAmount: 10,
          exchangeRate: 36.6,
          amount: 366,
          createdAt: new Date('2026-12-06T18:45:00.000Z'),
        },
        {
          id: 11,
          method: 'tarjeta' as const,
          methodSnapshotName: 'POS BAC',
          currency: 'NIO',
          amount: 358.5,
          reference: 'AUTH-7741',
          createdAt: new Date('2026-12-06T18:45:00.000Z'),
        },
      ],
    };

    const generated = buildInvoicePdf({
      order: referenceOrder,
      company: {
        businessName: 'Pizza To Go — Sucursal Central',
        address: 'Managua, Nicaragua',
        phone: '2255-0101',
        currencyCode: 'NIO',
        currencySymbol: 'C$',
        dgiResolutionNumber: 'DGI-RES-2026-09',
        dgiStartNumber: 1,
        dgiEndNumber: 5000,
      },
      generatedAt: new Date('2026-12-07T18:00:00.000Z'),
    });

    expect(generated.filename).toBe('factura-FAC-000458.pdf');
    expect(generated.buffer.subarray(0, 8).toString('ascii')).toBe('%PDF-1.4');
    expect(generated.buffer.toString('ascii')).toContain('%%EOF');

    const text = decodePdfWinAnsiTextLines(generated.buffer).join('\n');
    expect(text).toContain('PIZZA TO GO — SUCURSAL CENTRAL');
    expect(text).toContain('Resolución DGI: DGI-RES-2026-09');
    expect(text).toContain('FACTURA: FAC-000458   |   ESTADO: ANULADA');
    expect(text).toContain('Cliente: María José Ñamendy (8888-9999)');
    expect(text).toContain(
      'DETALLE DE ANULACIÓN (06/12/2026, 13:10): Error en método de pago digitado',
    );
    expect(text).toContain('Pizza Suprema Especial (Grande)');
    expect(text).toContain('+ Extra: Queso Mozzarella Extra');
    expect(text).toContain('Combo Familiar Navideño');
    expect(text).toContain('Regalía / Promoción: 1 und (-C$230.00)');
    expect(text).toContain('- 1x Gaseosa 2L');
    expect(text).toContain('Subtotal:');
    expect(text).toContain('C$680.00');
    expect(text).toContain('-C$50.00');
    expect(text).toContain('C$94.50');
    expect(text).toContain('C$724.50');
    expect(text).toContain(
      'Efectivo Dólares [USD]: C$366.00 (Original: USD 10.00 @ TC 36.60)',
    );
    expect(text).toContain('POS BAC [NIO]: C$358.50 — Ref: AUTH-7741');
  });
});
