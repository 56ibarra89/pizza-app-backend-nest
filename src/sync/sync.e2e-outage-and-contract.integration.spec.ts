import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  Injectable,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, SyncOutboxStatus } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { IS_PUBLIC_KEY, RolesGuard, UserRoleDto } from '../common';
import type { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import { PrismaService } from '../prisma/prisma.service';
import { SyncController } from './controllers/sync.controller';
import { SyncAuthGuard } from './guards/sync-auth.guard';
import { SyncConfigService } from './services/sync-config.service';
import { SyncOutboxWriterService } from './services/sync-outbox-writer.service';
import { SyncReceiverService } from './services/sync-receiver.service';
import { SyncSenderService } from './services/sync-sender.service';
import { SyncStatusService } from './services/sync-status.service';

const TEST_SHARED_TOKEN = 'sync_secret_token_32_chars_minimum_xyz987';

@Injectable()
class PublicAwareHeaderAuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest();
    const roleHeader = (req.headers['x-test-role'] as string) || 'admin';
    const permsHeader = req.headers['x-test-permissions'] as string | undefined;
    const permissions = permsHeader
      ? permsHeader
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean)
      : [];

    req.user = {
      id: 'admin-1',
      username: `user-${roleHeader}`,
      role: roleHeader as UserRoleDto,
      permissions,
    } satisfies AuthenticatedUser;
    return true;
  }
}

/**
 * Simulador transaccional en memoria de las tablas de negocio + sincronización
 * para ensayar corte de 2 horas, reinicio, pérdida de ACK HTTP y conciliación.
 */
function createInMemorySyncStore() {
  let seqCounter = 0n;
  let itemIdCounter = 0;
  let extraIdCounter = 0;
  let paymentIdCounter = 0;

  const outbox = new Map<string, any>();
  const receipts = new Map<string, any>();
  const checkpoints = new Map<string, any>();
  const entityVersions = new Map<string, any>();

  const correlativos = new Map<string, any>();
  const shifts = new Map<string, any>();
  const cashExpenses = new Map<string, any>();
  const customers = new Map<string, any>();
  const orders = new Map<string, any>();
  const orderItems = new Map<string, any>(); // key: syncId
  const orderItemExtras = new Map<string, any>(); // key: syncId
  const payments = new Map<string, any>(); // key: syncId
  const orderTables: Array<{ orderId: string; tableId: string }> = [];

  const allocateRolledBackSequence = () => {
    seqCounter += 1n;
  };

  const client: any = {
    $transaction: async (fn: (tx: any) => Promise<any>) => fn(client),
    $queryRaw: async () => [{ '?column?': 1 }],
    user: { findMany: async () => [] },
    product: { findMany: async () => [] },
    kitchen: { findMany: async () => [] },
    mesa: { findMany: async () => [] },
    cupon: { findUnique: async () => null },
    discountPromotion: { findUnique: async () => null },
    happyHourPromotion: { findUnique: async () => null },

    correlativo: {
      findUnique: async ({ where }: any) => correlativos.get(where.id) ?? null,
      findFirst: async ({ where }: any) => {
        for (const row of correlativos.values()) {
          if (
            (!where.documentType || row.documentType === where.documentType) &&
            (!where.status || row.status === where.status) &&
            (!where.id?.not || row.id !== where.id.not)
          ) {
            return row;
          }
        }
        return null;
      },
      update: async ({ where, data }: any) => {
        const cur = correlativos.get(where.id);
        const next = { ...cur, ...data };
        correlativos.set(where.id, next);
        return next;
      },
      upsert: async ({ where, create, update }: any) => {
        const cur = correlativos.get(where.id);
        const next = cur ? { ...cur, ...update } : { ...create };
        correlativos.set(where.id, next);
        return next;
      },
    },

    shift: {
      findUnique: async ({ where }: any) => shifts.get(where.id) ?? null,
      findFirst: async ({ where }: any) => {
        for (const row of shifts.values()) {
          if (
            (!where.status || row.status === where.status) &&
            (!where.id?.not || row.id !== where.id.not)
          ) {
            return row;
          }
        }
        return null;
      },
      update: async ({ where, data }: any) => {
        const cur = shifts.get(where.id);
        const next = { ...cur, ...data };
        shifts.set(where.id, next);
        return next;
      },
      upsert: async ({ where, create, update }: any) => {
        const cur = shifts.get(where.id);
        const next = cur ? { ...cur, ...update } : { ...create };
        shifts.set(where.id, next);
        return next;
      },
    },

    cashExpense: {
      findUnique: async ({ where, include }: any) => {
        const exp = cashExpenses.get(where.id);
        if (!exp) return null;
        return include?.shift
          ? { ...exp, shift: shifts.get(exp.shiftId) ?? null }
          : exp;
      },
      upsert: async ({ where, create, update }: any) => {
        const cur = cashExpenses.get(where.id);
        const next = cur ? { ...cur, ...update } : { ...create };
        cashExpenses.set(where.id, next);
        return next;
      },
    },

    customer: {
      findUnique: async ({ where }: any) => customers.get(where.id) ?? null,
      create: async ({ data }: any) => {
        customers.set(data.id, { ...data });
        return data;
      },
    },

    order: {
      findUnique: async ({ where, include }: any) => {
        const ord = orders.get(where.id);
        if (!ord) return null;
        if (!include) return ord;
        const items = [...orderItems.values()]
          .filter((i) => i.orderId === ord.id)
          .map((i) => ({
            ...i,
            extras: [...orderItemExtras.values()].filter(
              (e) => e.orderItemId === i.id,
            ),
          }));
        const ordPayments = [...payments.values()].filter(
          (p) => p.orderId === ord.id,
        );
        return {
          ...ord,
          items,
          payments: ordPayments,
          linkedTables: orderTables.filter((t) => t.orderId === ord.id),
          shift: ord.shiftId ? (shifts.get(ord.shiftId) ?? null) : null,
          invoiceCorrelativo: ord.invoiceCorrelativoId
            ? (correlativos.get(ord.invoiceCorrelativoId) ?? null)
            : null,
          customer: ord.customerId
            ? (customers.get(ord.customerId) ?? null)
            : null,
          cupon: null,
          discount: null,
          happyHour: null,
        };
      },
      findFirst: async ({ where }: any) => {
        for (const ord of orders.values()) {
          if (
            where.invoiceNumber &&
            ord.invoiceNumber === where.invoiceNumber &&
            (!where.id?.not || ord.id !== where.id.not)
          ) {
            return ord;
          }
        }
        return null;
      },
      upsert: async ({ where, create, update }: any) => {
        const cur = orders.get(where.id);
        const next = cur ? { ...cur, ...update } : { ...create };
        orders.set(where.id, next);
        return next;
      },
      deleteMany: async ({ where }: any) => {
        orders.delete(where.id);
        return { count: 1 };
      },
    },

    orderItem: {
      deleteMany: async ({ where }: any) => {
        const allowed = where.syncId?.notIn
          ? new Set<string>(where.syncId.notIn)
          : null;
        for (const [syncId, item] of orderItems.entries()) {
          if (item.orderId === where.orderId && (!allowed || !allowed.has(syncId))) {
            orderItems.delete(syncId);
          }
        }
      },
      upsert: async ({ where, create, update }: any) => {
        const cur = orderItems.get(where.syncId);
        const next = cur
          ? { ...cur, ...update }
          : { id: ++itemIdCounter, ...create };
        orderItems.set(where.syncId, next);
        return next;
      },
    },

    orderItemExtra: {
      deleteMany: async ({ where }: any) => {
        const allowed = where.syncId?.notIn
          ? new Set<string>(where.syncId.notIn)
          : null;
        for (const [syncId, extra] of orderItemExtras.entries()) {
          if (
            extra.orderItemId === where.orderItemId &&
            (!allowed || !allowed.has(syncId))
          ) {
            orderItemExtras.delete(syncId);
          }
        }
      },
      upsert: async ({ where, create, update }: any) => {
        const cur = orderItemExtras.get(where.syncId);
        const next = cur
          ? { ...cur, ...update }
          : { id: ++extraIdCounter, ...create };
        orderItemExtras.set(where.syncId, next);
        return next;
      },
    },

    payment: {
      deleteMany: async ({ where }: any) => {
        const allowed = where.syncId?.notIn
          ? new Set<string>(where.syncId.notIn)
          : null;
        for (const [syncId, pay] of payments.entries()) {
          if (pay.orderId === where.orderId && (!allowed || !allowed.has(syncId))) {
            payments.delete(syncId);
          }
        }
      },
      upsert: async ({ where, create, update }: any) => {
        const cur = payments.get(where.syncId);
        const next = cur
          ? { ...cur, ...update }
          : { id: ++paymentIdCounter, ...create };
        payments.set(where.syncId, next);
        return next;
      },
    },

    orderTable: {
      deleteMany: async ({ where }: any) => {
        for (let i = orderTables.length - 1; i >= 0; i -= 1) {
          if (orderTables[i].orderId === where.orderId) {
            orderTables.splice(i, 1);
          }
        }
      },
      createMany: async ({ data }: any) => {
        orderTables.push(...data);
      },
    },

    syncOutboxEvent: {
      create: async ({ data }: any) => {
        seqCounter += 1n;
        const createdAt = data.createdAt ?? new Date(Date.now() - 5_000);
        const row = {
          id: data.id ?? randomUUID(),
          sequenceNumber: seqCounter,
          status: SyncOutboxStatus.PENDING,
          attempts: 0,
          nextRetryAt: new Date(Date.now() - 5_000),
          lastAttemptAt: null,
          lastError: null,
          confirmedAt: null,
          createdAt,
          updatedAt: createdAt,
          ...data,
        };
        outbox.set(row.id, row);
        return row;
      },
      findMany: async ({ where, take }: any) => {
        const rows = [...outbox.values()]
          .filter((r) => {
            if (where?.status && r.status !== where.status) return false;
            if (
              where?.nextRetryAt?.lte &&
              r.nextRetryAt.getTime() > where.nextRetryAt.lte.getTime()
            ) {
              return false;
            }
            if (
              where?.createdAt?.lte &&
              r.createdAt.getTime() > where.createdAt.lte.getTime()
            ) {
              return false;
            }
            return true;
          })
          .sort((a, b) => Number(a.sequenceNumber - b.sequenceNumber));
        return typeof take === 'number' ? rows.slice(0, take) : rows;
      },
      findFirst: async ({ where, orderBy }: any) => {
        let rows = [...outbox.values()].filter((r) => {
          if (where?.originId && r.originId !== where.originId) return false;
          if (where?.generation && r.generation !== where.generation)
            return false;
          if (where?.status && r.status !== where.status) return false;
          if (
            where?.sequenceNumber?.lt !== undefined &&
            r.sequenceNumber >= where.sequenceNumber.lt
          ) {
            return false;
          }
          return true;
        });
        if (orderBy?.sequenceNumber === 'desc') {
          rows = rows.sort((a, b) =>
            Number(b.sequenceNumber - a.sequenceNumber),
          );
        } else if (orderBy?.createdAt === 'asc') {
          rows = rows.sort(
            (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
          );
        } else if (orderBy?.confirmedAt === 'desc') {
          rows = rows.sort(
            (a, b) =>
              (b.confirmedAt?.getTime() ?? 0) - (a.confirmedAt?.getTime() ?? 0),
          );
        }
        return rows[0] ?? null;
      },
      count: async ({ where }: any) =>
        [...outbox.values()].filter((r) => !where?.status || r.status === where.status)
          .length,
      update: async ({ where, data }: any) => {
        const cur = outbox.get(where.id);
        const attempts =
          typeof data.attempts === 'object' && data.attempts?.increment
            ? cur.attempts + data.attempts.increment
            : (data.attempts ?? cur.attempts);
        const next = { ...cur, ...data, attempts };
        outbox.set(where.id, next);
        return next;
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const [id, cur] of outbox.entries()) {
          if (where?.id?.in && !where.id.in.includes(id)) continue;
          if (where?.status && cur.status !== where.status) continue;
          outbox.set(id, { ...cur, ...data });
          count += 1;
        }
        return { count };
      },
      deleteMany: async ({ where }: any) => {
        let count = 0;
        for (const [id, cur] of outbox.entries()) {
          if (where?.status && cur.status !== where.status) continue;
          if (
            where?.confirmedAt?.lt &&
            (!cur.confirmedAt ||
              cur.confirmedAt.getTime() >= where.confirmedAt.lt.getTime())
          ) {
            continue;
          }
          outbox.delete(id);
          count += 1;
        }
        return { count };
      },
    },

    syncReceipt: {
      findMany: async ({ where }: any) =>
        [...receipts.values()].filter((r) =>
          where.eventId.in.includes(r.eventId),
        ),
      create: async ({ data }: any) => {
        const row = { appliedAt: new Date(), ...data };
        receipts.set(row.eventId, row);
        return row;
      },
    },

    syncOriginCheckpoint: {
      findUnique: async ({ where }: any) => {
        const key = `${where.originId_generation.originId}:${where.originId_generation.generation}`;
        return checkpoints.get(key) ?? null;
      },
      findMany: async () => [...checkpoints.values()],
      upsert: async ({ where, create, update }: any) => {
        const key = `${where.originId_generation.originId}:${where.originId_generation.generation}`;
        const cur = checkpoints.get(key);
        if (!cur) {
          const created = {
            contiguousSequence: 0n,
            highestSequenceSeen: 0n,
            appliedEventsCount: 0,
            supersededEventsCount: 0,
            lastEventTimestamp: null,
            lastBatchReceivedAt: null,
            lastHeartbeatAt: null,
            pendingGaps: null,
            lastError: null,
            lastErrorAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...create,
          };
          checkpoints.set(key, created);
          return created;
        }
        const appliedEventsCount =
          typeof update.appliedEventsCount === 'object' &&
          update.appliedEventsCount?.increment !== undefined
            ? cur.appliedEventsCount + update.appliedEventsCount.increment
            : (update.appliedEventsCount ?? cur.appliedEventsCount);
        const supersededEventsCount =
          typeof update.supersededEventsCount === 'object' &&
          update.supersededEventsCount?.increment !== undefined
            ? cur.supersededEventsCount + update.supersededEventsCount.increment
            : (update.supersededEventsCount ?? cur.supersededEventsCount);
        const next = {
          ...cur,
          ...update,
          appliedEventsCount,
          supersededEventsCount,
          updatedAt: new Date(),
        };
        checkpoints.set(key, next);
        return next;
      },
    },

    syncEntityVersion: {
      findUnique: async ({ where }: any) => {
        const key = `${where.entityType_entityId.entityType}:${where.entityType_entityId.entityId}`;
        return entityVersions.get(key) ?? null;
      },
      upsert: async ({ where, create, update }: any) => {
        const key = `${where.entityType_entityId.entityType}:${where.entityType_entityId.entityId}`;
        const cur = entityVersions.get(key);
        const next = cur
          ? { ...cur, ...update, updatedAt: new Date() }
          : { ...create, updatedAt: new Date() };
        entityVersions.set(key, next);
        return next;
      },
    },
  };

  return {
    client,
    allocateRolledBackSequence,
    maps: {
      outbox,
      receipts,
      checkpoints,
      orders,
      orderItems,
      orderItemExtras,
      payments,
      shifts,
      cashExpenses,
      correlativos,
    },
  };
}

describe('Fase 3 Sync Outage, Lost-ACK, Restart & HTTP Contract Integration', () => {
  let herokuApp: INestApplication;
  const herokuStore = createInMemorySyncStore();
  const localStore = createInMemorySyncStore();

  const herokuEnv: Record<string, string> = {
    SYNC_ROLE: 'receiver',
    SYNC_SHARED_TOKEN: TEST_SHARED_TOKEN,
    SYNC_FRESHNESS_STALE_SECONDS: '120',
    SYNC_FRESHNESS_UNKNOWN_SECONDS: '3600',
  };

  const localEnv: Record<string, string> = {
    SYNC_ROLE: 'sender',
    SYNC_OUTBOX_ENABLED: 'true',
    SYNC_ORIGIN_ID: 'local-diriamba',
    SYNC_GENERATION: '1',
    SYNC_REMOTE_URL: 'https://pizzatogo-api.herokuapp.com',
    SYNC_SHARED_TOKEN: TEST_SHARED_TOKEN,
    SYNC_BATCH_SIZE: '3',
    SYNC_RETRY_BASE_MS: '1000',
    SYNC_RETRY_MAX_MS: '60000',
    SYNC_OUTBOX_RETENTION_DAYS: '14',
  };

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [SyncController],
      providers: [
        {
          provide: ConfigService,
          useValue: { get: (k: string) => herokuEnv[k] },
        },
        { provide: PrismaService, useValue: herokuStore.client },
        SyncConfigService,
        SyncAuthGuard,
        SyncReceiverService,
        SyncSenderService,
        SyncStatusService,
        { provide: APP_GUARD, useClass: PublicAwareHeaderAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile();

    herokuApp = moduleRef.createNestApplication();
    herokuApp.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await herokuApp.init();
  });

  afterAll(async () => {
    await herokuApp.close();
  });

  it('protege POST /sync/batches con credencial dedicada y GET /sync/status con RBAC admin', async () => {
    const noToken = await request(herokuApp.getHttpServer())
      .post('/sync/batches')
      .send({
        contractVersion: 1,
        originId: 'local-diriamba',
        generation: 1,
        sentAt: '2026-12-07T18:00:00.000Z',
        events: [],
      });
    expect(noToken.status).toBe(401);

    const badToken = await request(herokuApp.getHttpServer())
      .post('/sync/batches')
      .set('Authorization', 'Bearer token_equivocado_pero_largo_1234567890')
      .send({
        contractVersion: 1,
        originId: 'local-diriamba',
        generation: 1,
        sentAt: '2026-12-07T18:00:00.000Z',
        events: [],
      });
    expect(badToken.status).toBe(401);

    const forbiddenStatus = await request(herokuApp.getHttpServer())
      .get('/sync/status')
      .set('x-test-role', 'cajero')
      .set('x-test-permissions', 'settings.read');
    expect(forbiddenStatus.status).toBe(403);

    const okStatus = await request(herokuApp.getHttpServer())
      .get('/sync/status')
      .set('x-test-role', 'admin')
      .set('x-test-permissions', 'settings.read');
    expect(okStatus.status).toBe(200);
    expect(okStatus.body.role).toBe('receiver');

    const peer = (role: string, permission: string) =>
      request(herokuApp.getHttpServer())
        .get('/sync/peer')
        .set('x-test-role', role)
        .set('x-test-permissions', permission);
    expect((await peer('cajero', 'settings.read')).status).toBe(403);
    expect((await peer('admin', 'products.read')).status).toBe(403);
    const okPeer = await peer('admin', 'settings.read');
    expect(okPeer.status).toBe(200);
    expect(okPeer.body).toMatchObject({ configured: false, reachable: false });
  });

  it('supera corte de 2h, reinicio, hueco de rollback PG y pérdida de confirmación HTTP sin duplicados', async () => {
    const localConfig = new SyncConfigService({
      get: (k: string) => localEnv[k],
    } as never);
    const writer = new SyncOutboxWriterService(localConfig);

    // 1. Registrar operaciones comerciales en local durante un corte de internet de 2 horas
    const correlativoId = randomUUID();
    const shiftId = randomUUID();
    const expenseId = randomUUID();
    const paidOrderId = randomUUID();
    const voidedOrderId = randomUUID();

    const baseTime = new Date('2026-12-07T15:00:00.000Z');
    localStore.maps.correlativos.set(correlativoId, {
      id: correlativoId,
      documentType: 'FACTURA',
      resolutionNumber: 'AUTO-202612',
      prefix: 'FAC-202612-',
      startNumber: 1,
      endNumber: 999999,
      currentNumber: 3,
      issueDate: baseTime,
      expirationDate: new Date('2026-12-31T23:59:59.000Z'),
      status: 'ACTIVO',
      createdAt: baseTime,
    });
    await writer.recordCorrelativoById(
      localStore.client,
      correlativoId,
      baseTime,
    );

    localStore.maps.shifts.set(shiftId, {
      id: shiftId,
      startTime: baseTime,
      endTime: null,
      openingAmount: new Prisma.Decimal('1000.00'),
      closingAmount: null,
      cashSales: new Prisma.Decimal('0.00'),
      cardSales: new Prisma.Decimal('0.00'),
      appSales: new Prisma.Decimal('0.00'),
      totalSales: new Prisma.Decimal('0.00'),
      expectedCash: null,
      totalExpensesSnapshot: null,
      cashDifference: null,
      declaredCardAmount: null,
      cardDifference: null,
      declaredAppAmount: null,
      appDifference: null,
      totalDeclaredAmount: null,
      totalDifference: null,
      discrepancyReason: null,
      authorizedById: null,
      authorizedBySnapshotName: null,
      authorizedByRole: null,
      denominationBreakdown: null,
      paymentBreakdown: null,
      totalPaymentCommission: null,
      netSales: null,
      status: 'OPEN',
      closeType: null,
      notes: 'Turno mañana',
      cashierId: 'local-only-user-id',
      cashRegisterSnapshotName: 'Caja Principal',
      cashierSnapshotName: 'caja1',
      createdAt: baseTime,
      updatedAt: baseTime,
    });
    await writer.recordShiftById(localStore.client, shiftId, 'UPSERT');

    // Simular una transacción local abortada que consumió un número de secuencia en PostgreSQL
    localStore.allocateRolledBackSequence();

    localStore.maps.cashExpenses.set(expenseId, {
      id: expenseId,
      shiftId,
      amount: new Prisma.Decimal('150.00'),
      category: 'INSUMOS_URGENTES',
      reason: 'Hielo',
      voucherNumber: 'V-01',
      notes: null,
      cashierId: 'local-only-user-id',
      cashierSnapshotName: 'caja1',
      createdAt: new Date('2026-12-07T15:15:00.000Z'),
      updatedAt: new Date('2026-12-07T15:15:00.000Z'),
    });
    await writer.recordCashExpenseById(localStore.client, expenseId);

    // Orden 1 cobrada con pago mixto NIO + USD, línea con extra y factura emitida
    const item1SyncId = randomUUID();
    const extra1SyncId = randomUUID();
    const payNioSyncId = randomUUID();
    const payUsdSyncId = randomUUID();
    const paidAt = new Date('2026-12-07T15:30:00.000Z');

    localStore.maps.orders.set(paidOrderId, {
      id: paidOrderId,
      subTotal: new Prisma.Decimal('600.00'),
      discountAmount: new Prisma.Decimal('0.00'),
      taxAmount: new Prisma.Decimal('90.00'),
      total: new Prisma.Decimal('690.00'),
      status: 'PAID',
      timestamp: new Date('2026-12-07T15:20:00.000Z'),
      createdAt: new Date('2026-12-07T15:20:00.000Z'),
      updatedAt: paidAt,
      paidAt,
      orderType: 'LOCAL',
      isSentToKitchen: true,
      customerTendered: new Prisma.Decimal('690.00'),
      deliveryChange: null,
      kitchenReadyAt: paidAt,
      deliveryStartedAt: null,
      deliveredAt: null,
      deliverySlaAlertedAt: null,
      cashierId: 'local-only-user-id',
      cashierSnapshotName: 'caja1',
      waiterId: 'local-only-waiter-id',
      waiterSnapshotName: 'mesero1',
      driverId: null,
      customerId: null,
      customerSnapshotName: 'Cliente Mostrador',
      customerPhoneSnapshot: null,
      customerRucSnapshot: 'RUC-PRUEBA-1',
      customerAddress: null,
      shiftId,
      parentOrderId: null,
      splitAccountName: null,
      splitMode: null,
      couponConsumptionRecorded: false,
      pendingCertificateSerials: null,
      invoiceCorrelativoId: correlativoId,
      invoiceDocumentType: 'FACTURA',
      invoiceResolutionNumber: 'AUTO-202612',
      invoicePrefix: 'FAC-202612-',
      invoiceIssuedNumber: 1,
      invoiceNumber: 'FAC-202612-000001',
      invoiceIssuedAt: paidAt,
      cancelReason: null,
      cancellationReasonId: null,
      cancellationReasonLabel: null,
      cancellationCategory: null,
      cancellationCountsAsWaste: false,
      cancellationWasPrepared: false,
      cancellationRequiresSupervisor: false,
      cancellationLossAmount: null,
      cancelledAt: null,
      cancelledById: null,
    });
    localStore.maps.orderItems.set(item1SyncId, {
      id: 101,
      syncId: item1SyncId,
      orderId: paidOrderId,
      productId: 'local-only-product-id',
      name: 'Pizza Suprema',
      price: new Prisma.Decimal('540.00'),
      size: 'grande',
      quantity: 1,
      note: null,
      kitchenModifiers: null,
      giftQuantity: 0,
      giftReason: null,
      splitTransferredFromParent: null,
      isSentToKitchen: true,
      sentAt: paidAt,
      kitchenStatus: 'DELIVERED',
      requiresPreparation: true,
      kitchenId: 'local-only-kitchen-id',
      isCombo: false,
      comboSelections: null,
      createdAt: paidAt,
      updatedAt: paidAt,
    });
    localStore.maps.orderItemExtras.set(extra1SyncId, {
      id: 201,
      syncId: extra1SyncId,
      orderItemId: 101,
      name: 'Jamón',
      price: new Prisma.Decimal('60.00'),
    });
    localStore.maps.payments.set(payNioSyncId, {
      id: 301,
      syncId: payNioSyncId,
      orderId: paidOrderId,
      method: 'EFECTIVO',
      amount: new Prisma.Decimal('325.00'),
      reference: null,
      methodConfigId: 'cash-nio',
      methodSnapshotName: 'Efectivo C$',
      methodType: 'CASH',
      currency: 'NIO',
      originalAmount: new Prisma.Decimal('325.0000'),
      exchangeRate: new Prisma.Decimal('1.0000'),
      commissionRate: null,
      commissionAmount: null,
      cashierId: 'local-only-user-id',
      cashierSnapshotName: 'caja1',
      createdAt: paidAt,
    });
    localStore.maps.payments.set(payUsdSyncId, {
      id: 302,
      syncId: payUsdSyncId,
      orderId: paidOrderId,
      method: 'EFECTIVO',
      amount: new Prisma.Decimal('365.00'),
      reference: null,
      methodConfigId: 'cash-usd',
      methodSnapshotName: 'Efectivo USD',
      methodType: 'CASH',
      currency: 'USD',
      originalAmount: new Prisma.Decimal('10.0000'),
      exchangeRate: new Prisma.Decimal('36.5000'),
      commissionRate: null,
      commissionAmount: null,
      cashierId: 'local-only-user-id',
      cashierSnapshotName: 'caja1',
      createdAt: paidAt,
    });
    await writer.recordOrderById(localStore.client, paidOrderId, 'FINALIZE');

    // Orden 2 emitida y posteriormente ANULADA durante el corte
    const voidedInitialTime = new Date('2026-12-07T16:00:00.000Z');
    localStore.maps.orders.set(voidedOrderId, {
      ...localStore.maps.orders.get(paidOrderId),
      id: voidedOrderId,
      total: new Prisma.Decimal('230.00'),
      subTotal: new Prisma.Decimal('200.00'),
      taxAmount: new Prisma.Decimal('30.00'),
      invoiceIssuedNumber: 2,
      invoiceNumber: 'FAC-202612-000002',
      timestamp: voidedInitialTime,
      createdAt: voidedInitialTime,
      updatedAt: voidedInitialTime,
      paidAt: voidedInitialTime,
      invoiceIssuedAt: voidedInitialTime,
    });
    await writer.recordOrderById(localStore.client, voidedOrderId, 'FINALIZE');

    const cancelledTime = new Date('2026-12-07T16:25:00.000Z');
    localStore.maps.orders.set(voidedOrderId, {
      ...localStore.maps.orders.get(voidedOrderId),
      status: 'CANCELLED',
      cancelReason: 'Error de digitación',
      cancellationReasonId: 'error-digitacion',
      cancellationReasonLabel: 'Error de digitación',
      cancelledAt: cancelledTime,
      updatedAt: cancelledTime,
    });
    await writer.recordOrderById(localStore.client, voidedOrderId, 'CANCEL');

    // Cierre del turno al final de las 2 horas sin internet
    const closedTime = new Date('2026-12-07T16:55:00.000Z');
    localStore.maps.shifts.set(shiftId, {
      ...localStore.maps.shifts.get(shiftId),
      status: 'CLOSED',
      closeType: 'END_OF_DAY',
      endTime: closedTime,
      closingAmount: new Prisma.Decimal('1540.00'),
      cashSales: new Prisma.Decimal('690.00'),
      totalSales: new Prisma.Decimal('690.00'),
      updatedAt: closedTime,
    });
    await writer.recordShiftById(localStore.client, shiftId, 'CLOSE');

    expect(localStore.maps.outbox.size).toBe(7);

    // 2. Intento de envío durante el corte de internet -> marca backoff y estado RETRYING_TRANSIENT
    const senderBeforeRestart = new SyncSenderService(
      localStore.client,
      localConfig,
    );
    senderBeforeRestart.setTransportForTesting({
      sendBatch: async () => {
        throw new Error('ENOTFOUND pizzatogo-api.herokuapp.com');
      },
    });
    const failedFlush = await senderBeforeRestart.flushPendingBatches();
    expect(failedFlush.confirmedCount).toBe(0);

    const localStatusDuringOutage = await new SyncStatusService(
      localStore.client,
      localConfig,
      senderBeforeRestart,
    ).getStatus();
    expect(localStatusDuringOutage.outbox.senderHealth).toBe(
      'RETRYING_TRANSIENT',
    );
    expect(localStatusDuringOutage.outbox.pendingCount).toBe(7);

    // Adelantar el reloj de nextRetryAt (simulando que pasaron los segundos de backoff tras 2 horas)
    for (const row of localStore.maps.outbox.values()) {
      row.nextRetryAt = new Date(Date.now() - 1000);
    }

    // 3. Simular REINICIO del proceso local (nueva instancia de SyncSenderService sobre BD persistida)
    //    y PÉRDIDA DE CONFIRMACIÓN HTTP en el primer lote (Heroku aplica y guarda recibos, pero la red corta la respuesta)
    const restartedSender = new SyncSenderService(
      localStore.client,
      localConfig,
    );
    let dropFirstResponse = true;
    let httpCallsCount = 0;

    restartedSender.setTransportForTesting({
      sendBatch: async (_url, token, batch) => {
        httpCallsCount += 1;
        const res = await request(herokuApp.getHttpServer())
          .post('/sync/batches')
          .set('Authorization', `Bearer ${token}`)
          .send(batch);
        expect(res.status).toBe(200);

        if (dropFirstResponse) {
          dropFirstResponse = false;
          throw new Error('ECONNRESET: respuesta perdida tras commit remoto');
        }
        return res.body;
      },
    });

    // El primer intento procesa el lote 1 en Heroku pero pierde la respuesta
    await restartedSender.flushPendingBatches();
    expect(herokuStore.maps.receipts.size).toBe(3);
    // Los 7 eventos siguen PENDING en local porque se perdió la respuesta
    expect(
      [...localStore.maps.outbox.values()].filter(
        (e) => e.status === SyncOutboxStatus.PENDING,
      ).length,
    ).toBe(7);

    // Expirar backoff para reintentar al volver internet estable
    for (const row of localStore.maps.outbox.values()) {
      row.nextRetryAt = new Date(Date.now() - 1000);
    }

    const recoveryFlush = await restartedSender.flushPendingBatches();
    expect(recoveryFlush.confirmedCount).toBe(7);
    expect(recoveryFlush.rejectedCount).toBe(0);

    // 4. Con la cola vacía, un nuevo ciclo NO realiza llamadas HTTP (ahorro de horas Eco)
    const callsBeforeIdleCheck = httpCallsCount;
    await restartedSender.flushPendingBatches();
    expect(httpCallsCount).toBe(callsBeforeIdleCheck);

    // 5. Verificar conciliación exacta en Heroku sin duplicados y sin huecos falsos por el rollback PG
    expect(herokuStore.maps.orders.size).toBe(2);
    expect(herokuStore.maps.orders.get(paidOrderId)?.status).toBe('PAID');
    expect(
      herokuStore.maps.orders.get(paidOrderId)?.customerRucSnapshot,
    ).toBe('RUC-PRUEBA-1');
    expect(herokuStore.maps.orders.get(paidOrderId)?.invoiceNumber).toBe(
      'FAC-202612-000001',
    );
    expect(herokuStore.maps.orders.get(voidedOrderId)?.status).toBe(
      'CANCELLED',
    );
    expect(herokuStore.maps.orderItems.has(item1SyncId)).toBe(true);
    expect(herokuStore.maps.orderItemExtras.has(extra1SyncId)).toBe(true);
    expect(herokuStore.maps.payments.has(payNioSyncId)).toBe(true);
    expect(herokuStore.maps.payments.has(payUsdSyncId)).toBe(true);
    expect(herokuStore.maps.payments.size).toBe(2);
    expect(herokuStore.maps.shifts.get(shiftId)?.status).toBe('CLOSED');
    expect(herokuStore.maps.cashExpenses.has(expenseId)).toBe(true);

    const herokuStatusRes = await request(herokuApp.getHttpServer())
      .get('/sync/status')
      .set('x-test-role', 'admin')
      .set('x-test-permissions', 'settings.read');
    expect(herokuStatusRes.status).toBe(200);
    expect(herokuStatusRes.body.checkpoints[0]).toMatchObject({
      originId: 'local-diriamba',
      generation: 1,
      // 7 eventos confirmados + 1 secuencia abortada = secuencia 8 alcanzada sin huecos pendientes
      contiguousSequence: 8,
      highestSequenceSeen: 8,
      appliedEventsCount: 7,
      pendingGaps: [],
      freshnessStatus: 'UP_TO_DATE',
    });

    // 6. Verificar protección monotónica de versión ante un mensaje atrasado (SUPERSEDED)
    const staleBatchRes = await request(herokuApp.getHttpServer())
      .post('/sync/batches')
      .set('Authorization', `Bearer ${TEST_SHARED_TOKEN}`)
      .send({
        contractVersion: 1,
        originId: 'local-diriamba',
        generation: 1,
        sentAt: new Date().toISOString(),
        events: [
          {
            eventId: randomUUID(),
            sequenceNumber: 9,
            previousCommittedSequence: 8,
            schemaVersion: 1,
            entityType: 'ORDER',
            entityId: voidedOrderId,
            operation: 'UPSERT',
            // Marca temporal anterior a la anulación ya aplicada (16:25Z)
            entityVersionAt: '2026-12-07T16:01:00.000Z',
            businessDate: '2026-12-07',
            payload: { id: voidedOrderId, status: 'PAID', total: '230.00' },
          },
        ],
      });
    expect(staleBatchRes.status).toBe(200);
    expect(staleBatchRes.body.supersededEventIds).toHaveLength(1);
    // La orden en Heroku sigue CANCELLED (nunca retrocede a PAID)
    expect(herokuStore.maps.orders.get(voidedOrderId)?.status).toBe(
      'CANCELLED',
    );

    // 7. Verificar depuración por retención técnica de eventos CONFIRMED antiguos
    const firstOutboxId = [...localStore.maps.outbox.keys()][0];
    localStore.maps.outbox.get(firstOutboxId).confirmedAt = new Date(
      Date.now() - 20 * 24 * 60 * 60 * 1000,
    );
    const pruned = await restartedSender.pruneConfirmedEvents();
    expect(pruned).toBe(1);
    expect(localStore.maps.outbox.size).toBe(6);
  });
});
