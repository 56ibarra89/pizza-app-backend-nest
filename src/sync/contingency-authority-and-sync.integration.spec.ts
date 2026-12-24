import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  INestApplication,
  Injectable,
  Param,
  Patch,
  Post,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  IS_PUBLIC_KEY,
  Permissions,
  ReadOnlyQueryModeGuard,
  Roles,
  RolesGuard,
  UserRoleDto,
  WriteAuthorityDrainInterceptor,
} from '../common';
import type { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import { PrismaService } from '../prisma/prisma.service';
import { ContingencyController } from './controllers/contingency.controller';
import { SyncController } from './controllers/sync.controller';
import { SYNC_CONTRACT_VERSION } from './entities/sync-payload.types';
import { SyncAuthGuard } from './guards/sync-auth.guard';
import { ContingencyReadinessService } from './services/contingency-readiness.service';
import { SyncConfigService } from './services/sync-config.service';
import { SyncReceiverService } from './services/sync-receiver.service';
import { SyncSenderService } from './services/sync-sender.service';
import { SyncStatusService } from './services/sync-status.service';
import { WriteAuthorityService } from './services/write-authority.service';

@Injectable()
class HeaderAuthTestGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | undefined>;
      user?: AuthenticatedUser;
    }>();
    const role = req.headers['x-test-role'] as UserRoleDto | undefined;
    if (!role) throw new UnauthorizedException();
    req.user = {
      id: 'admin-1',
      username: req.headers['x-test-user'] || 'responsable',
      role,
      permissions: (req.headers['x-test-permissions'] ?? '')
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean),
    };
    return true;
  }
}

@Controller('orders')
class SimulatedOperationalOrdersController {
  @Post()
  @Roles(UserRoleDto.admin, UserRoleDto.cajero)
  @Permissions('orders.manage')
  createOrder(@Body() body: Record<string, unknown>) {
    return { ok: true, action: 'order-created', body };
  }

  @Patch(':id/finalize')
  @Roles(UserRoleDto.admin, UserRoleDto.cajero)
  @Permissions('orders.finalize')
  finalizeOrder(@Param('id') id: string) {
    return { ok: true, action: 'order-finalized', id };
  }
}

function createInMemoryContingencyPrisma() {
  const state = {
    authority: null as Record<string, any> | null,
    transitions: [] as Array<Record<string, any>>,
    kitchens: new Map<string, any>(),
    categories: new Map<string, any>(),
    categoryExtras: new Map<string, any>(),
    categoryExtraPrices: new Map<string, any>(),
    products: new Map<string, any>(),
    productPrices: new Map<string, any>(),
    comboGroups: new Map<string, any>(),
    mesas: new Map<string, any>(),
    appConfigs: new Map<string, any>(),
    discounts: new Map<string, any>(),
    happyHours: new Map<string, any>(),
    coupons: new Map<string, any>(),
    certificates: new Map<string, any>(),
    correlativos: new Map<string, any>(),
    shifts: new Map<string, any>(),
    orders: new Map<string, any>(),
    orderItems: new Map<string, any>(),
    payments: new Map<string, any>(),
    orderTables: [] as Array<{ orderId: string; tableId: string }>,
    users: new Map<string, any>([
      [
        'u-cajero-1',
        {
          id: 'u-cajero-1',
          role: 'CAJERO_PRINCIPAL',
          isActive: true,
          accessRole: { code: 'cajero_principal' },
          kitchenAssignments: [],
        },
      ],
      [
        'u-cocinero-1',
        {
          id: 'u-cocinero-1',
          role: 'COCINERO',
          isActive: true,
          accessRole: { code: 'cocinero' },
          kitchenAssignments: [{ id: 'ka-1' }],
        },
      ],
      [
        'u-dueno-1',
        {
          id: 'u-dueno-1',
          role: 'ADMIN',
          isActive: true,
          accessRole: { code: 'dueno_consulta' },
          kitchenAssignments: [],
        },
      ],
    ]),
    receipts: new Map<string, any>(),
    checkpoints: new Map<string, any>(),
    versions: new Map<string, any>(),
    outbox: [] as Array<any>,
  };

  let nextNumericId = 1;

  const client: any = {
    _state: state,
    $transaction: async (fn: (tx: any) => Promise<any>) => fn(client),
    $queryRaw: async () => [{ ok: 1 }],
    writeAuthorityState: {
      findUnique: async () => state.authority,
      upsert: async ({ create, update }: any) => {
        state.authority = state.authority
          ? { ...state.authority, ...update }
          : { ...create };
        return state.authority;
      },
    },
    writeAuthorityTransition: {
      create: async ({ data }: any) => {
        state.transitions.push(data);
        return data;
      },
    },
    syncOutboxEvent: {
      count: async () => 0,
      findFirst: async () => state.outbox[state.outbox.length - 1] ?? null,
      findMany: async () => [],
      deleteMany: async () => ({ count: 0 }),
    },
    syncReceipt: {
      findMany: async ({ where }: any) => {
        const ids: string[] = where?.eventId?.in ?? [];
        return ids
          .filter((id) => state.receipts.has(id))
          .map((eventId) => ({ eventId }));
      },
      create: async ({ data }: any) => {
        state.receipts.set(data.eventId, data);
        return data;
      },
      deleteMany: async () => ({ count: 0 }),
    },
    syncOriginCheckpoint: {
      findUnique: async ({ where }: any) => {
        const key = `${where.originId_generation.originId}:${where.originId_generation.generation}`;
        return state.checkpoints.get(key) ?? null;
      },
      findFirst: async () => [...state.checkpoints.values()][0] ?? null,
      findMany: async () => [...state.checkpoints.values()],
      upsert: async ({ where, create, update }: any) => {
        const key = `${where.originId_generation.originId}:${where.originId_generation.generation}`;
        const prev = state.checkpoints.get(key);
        const next = prev
          ? {
              ...prev,
              ...update,
              appliedEventsCount:
                prev.appliedEventsCount +
                (update.appliedEventsCount?.increment ?? 0),
              supersededEventsCount:
                prev.supersededEventsCount +
                (update.supersededEventsCount?.increment ?? 0),
              updatedAt: new Date(),
            }
          : {
              appliedEventsCount: 0,
              supersededEventsCount: 0,
              contiguousSequence: 0n,
              highestSequenceSeen: 0n,
              pendingGaps: null,
              lastError: null,
              lastErrorAt: null,
              updatedAt: new Date(),
              ...create,
            };
        state.checkpoints.set(key, next);
        return next;
      },
    },
    syncEntityVersion: {
      findUnique: async ({ where }: any) => {
        const key = `${where.entityType_entityId.entityType}:${where.entityType_entityId.entityId}`;
        return state.versions.get(key) ?? null;
      },
      upsert: async ({ where, create, update }: any) => {
        const key = `${where.entityType_entityId.entityType}:${where.entityType_entityId.entityId}`;
        const next = state.versions.has(key)
          ? { ...state.versions.get(key), ...update }
          : create;
        state.versions.set(key, next);
        return next;
      },
    },
    kitchen: {
      findFirst: async ({ where }: any) =>
        [...state.kitchens.values()].find(
          (k) => k.name === where.name && k.id !== where.id?.not,
        ) ?? null,
      findUnique: async ({ where }: any) => state.kitchens.get(where.id) ?? null,
      findMany: async ({ where }: any = {}) =>
        [...state.kitchens.values()].filter((k) =>
          where?.isActive !== undefined
            ? k.isActive === where.isActive
            : where?.id?.in
              ? where.id.in.includes(k.id)
              : true,
        ),
      upsert: async ({ where, create, update }: any) => {
        const row = state.kitchens.has(where.id)
          ? { ...state.kitchens.get(where.id), ...update }
          : create;
        state.kitchens.set(where.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = { ...state.kitchens.get(where.id), ...data };
        state.kitchens.set(where.id, row);
        return row;
      },
      deleteMany: async ({ where }: any) => {
        state.kitchens.delete(where.id);
        return { count: 1 };
      },
    },
    category: {
      findFirst: async ({ where }: any) =>
        [...state.categories.values()].find(
          (c) => c.label === where.label && c.id !== where.id?.not,
        ) ?? null,
      findUnique: async ({ where }: any) =>
        state.categories.get(where.id) ?? null,
      findMany: async ({ where }: any = {}) =>
        [...state.categories.values()].filter((c) => {
          if (where?.deletedAt === null && c.deletedAt !== null) return false;
          if (where?.id?.in && !where.id.in.includes(c.id)) return false;
          return true;
        }),
      upsert: async ({ where, create, update }: any) => {
        const row = state.categories.has(where.id)
          ? { ...state.categories.get(where.id), ...update }
          : create;
        state.categories.set(where.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = { ...state.categories.get(where.id), ...data };
        state.categories.set(where.id, row);
        return row;
      },
      updateMany: async () => ({ count: 0 }),
    },
    categoryExtra: {
      findFirst: async () => null,
      deleteMany: async () => ({ count: 0 }),
      delete: async () => ({}),
      upsert: async ({ where, create, update }: any) => {
        const row = state.categoryExtras.has(where.id)
          ? { ...state.categoryExtras.get(where.id), ...update }
          : create;
        state.categoryExtras.set(where.id, row);
        return row;
      },
    },
    categoryExtraPrice: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async ({ data }: any) => {
        data.forEach((p: any) => state.categoryExtraPrices.set(p.id, p));
        return { count: data.length };
      },
    },
    product: {
      findFirst: async () => null,
      findUnique: async ({ where }: any) => state.products.get(where.id) ?? null,
      findMany: async ({ where }: any = {}) =>
        [...state.products.values()].filter((p) =>
          where?.id?.in ? where.id.in.includes(p.id) : true,
        ),
      count: async ({ where }: any = {}) =>
        [...state.products.values()].filter((p) => {
          if (where?.deletedAt === null && p.deletedAt !== null) return false;
          if (where?.isActive !== undefined && p.isActive !== where.isActive) {
            return false;
          }
          if (where?.isCombo !== undefined && p.isCombo !== where.isCombo) {
            return false;
          }
          return true;
        }).length,
      upsert: async ({ where, create, update }: any) => {
        const row = state.products.has(where.id)
          ? { ...state.products.get(where.id), ...update }
          : create;
        state.products.set(where.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = { ...state.products.get(where.id), ...data };
        state.products.set(where.id, row);
        return row;
      },
    },
    productPrice: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async ({ data }: any) => {
        data.forEach((p: any) => state.productPrices.set(p.id, p));
        return { count: data.length };
      },
    },
    comboGroup: {
      deleteMany: async () => ({ count: 0 }),
      create: async ({ data }: any) => {
        state.comboGroups.set(data.id, data);
        return data;
      },
    },
    mesa: {
      findFirst: async () => null,
      findMany: async ({ where }: any = {}) =>
        [...state.mesas.values()].filter((m) => {
          if (where?.isActive !== undefined && m.isActive !== where.isActive) {
            return false;
          }
          if (where?.id?.in && !where.id.in.includes(m.id)) return false;
          return true;
        }),
      upsert: async ({ where, create, update }: any) => {
        const row = state.mesas.has(where.id)
          ? { ...state.mesas.get(where.id), ...update }
          : create;
        state.mesas.set(where.id, row);
        return row;
      },
      deleteMany: async () => ({ count: 0 }),
      updateMany: async () => ({ count: 0 }),
    },
    appConfig: {
      findMany: async ({ where }: any = {}) =>
        [...state.appConfigs.values()].filter((c) =>
          where?.id?.in ? where.id.in.includes(c.id) : true,
        ),
      upsert: async ({ where, create, update }: any) => {
        const row = state.appConfigs.has(where.id)
          ? { ...state.appConfigs.get(where.id), ...update }
          : create;
        state.appConfigs.set(where.id, row);
        return row;
      },
    },
    discountPromotion: {
      findUnique: async ({ where }: any) =>
        state.discounts.get(where.syncId) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const prev = state.discounts.get(where.syncId);
        const row = prev
          ? { ...prev, ...update }
          : { id: nextNumericId++, ...create };
        state.discounts.set(where.syncId, row);
        return row;
      },
    },
    discountProduct: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async () => ({ count: 0 }),
    },
    discountCategory: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async () => ({ count: 0 }),
    },
    happyHourPromotion: {
      findUnique: async ({ where }: any) =>
        state.happyHours.get(where.syncId) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const prev = state.happyHours.get(where.syncId);
        const row = prev
          ? { ...prev, ...update }
          : { id: nextNumericId++, ...create };
        state.happyHours.set(where.syncId, row);
        return row;
      },
    },
    happyHourProduct: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async () => ({ count: 0 }),
    },
    happyHourCategory: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async () => ({ count: 0 }),
    },
    cupon: {
      findUnique: async ({ where }: any) =>
        state.coupons.get(where.code) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const prev = state.coupons.get(where.code);
        const row = prev
          ? { ...prev, ...update }
          : { id: nextNumericId++, ...create };
        state.coupons.set(where.code, row);
        return row;
      },
    },
    certificado: {
      upsert: async ({ where, create, update }: any) => {
        const prev = state.certificates.get(where.serial);
        const row = prev
          ? { ...prev, ...update }
          : { id: nextNumericId++, ...create };
        state.certificates.set(where.serial, row);
        return row;
      },
    },
    certificadoItem: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async () => ({ count: 0 }),
    },
    correlativo: {
      findFirst: async ({ where }: any) =>
        [...state.correlativos.values()].find(
          (c) =>
            (!where?.status || c.status === where.status) &&
            (!where?.id?.not || c.id !== where.id.not),
        ) ?? null,
      findUnique: async ({ where }: any) =>
        state.correlativos.get(where.id) ?? null,
      findMany: async () => [...state.correlativos.values()],
      update: async ({ where, data }: any) => {
        const row = { ...state.correlativos.get(where.id), ...data };
        state.correlativos.set(where.id, row);
        return row;
      },
      updateMany: async () => ({ count: 0 }),
      upsert: async ({ where, create, update }: any) => {
        const row = state.correlativos.has(where.id)
          ? { ...state.correlativos.get(where.id), ...update }
          : create;
        state.correlativos.set(where.id, row);
        return row;
      },
    },
    shift: {
      findFirst: async ({ where }: any) =>
        [...state.shifts.values()].find(
          (s) =>
            (!where?.status || s.status === where.status) &&
            (!where?.id?.not || s.id !== where.id.not),
        ) ?? null,
      findUnique: async ({ where }: any) => state.shifts.get(where.id) ?? null,
      findMany: async ({ where }: any = {}) =>
        [...state.shifts.values()].filter((s) => {
          if (where?.status && s.status !== where.status) return false;
          if (where?.id?.in && !where.id.in.includes(s.id)) return false;
          return true;
        }),
      update: async ({ where, data }: any) => {
        const row = { ...state.shifts.get(where.id), ...data };
        state.shifts.set(where.id, row);
        return row;
      },
      updateMany: async () => ({ count: 0 }),
      upsert: async ({ where, create, update }: any) => {
        const row = state.shifts.has(where.id)
          ? { ...state.shifts.get(where.id), ...update }
          : create;
        state.shifts.set(where.id, row);
        return row;
      },
    },
    customer: {
      findUnique: async () => null,
      upsert: async ({ create }: any) => create,
    },
    user: {
      findMany: async ({ where }: any = {}) =>
        [...state.users.values()].filter((u) =>
          where?.id?.in ? where.id.in.includes(u.id) : true,
        ),
    },
    order: {
      findUnique: async ({ where }: any) => state.orders.get(where.id) ?? null,
      findFirst: async () => null,
      findMany: async () =>
        [...state.orders.values()]
          .filter((o) => !['PAID', 'CANCELLED'].includes(o.status))
          .map((o) => ({
            ...o,
            linkedTables: state.orderTables.filter((t) => t.orderId === o.id),
            items: [...state.orderItems.values()].filter(
              (it) => it.orderId === o.id,
            ),
          })),
      upsert: async ({ where, create, update }: any) => {
        const row = state.orders.has(where.id)
          ? { ...state.orders.get(where.id), ...update }
          : create;
        state.orders.set(where.id, row);
        return row;
      },
      deleteMany: async () => ({ count: 0 }),
    },
    orderItem: {
      findMany: async () => [],
      deleteMany: async () => ({ count: 0 }),
      upsert: async ({ where, create, update }: any) => {
        const prev = state.orderItems.get(where.syncId);
        const row = prev
          ? { ...prev, ...update }
          : { id: nextNumericId++, ...create };
        state.orderItems.set(where.syncId, row);
        return row;
      },
      updateMany: async () => ({ count: 0 }),
    },
    orderItemExtra: {
      deleteMany: async () => ({ count: 0 }),
      upsert: async ({ create }: any) => create,
    },
    payment: {
      deleteMany: async () => ({ count: 0 }),
      upsert: async ({ where, create, update }: any) => {
        const row = state.payments.has(where.syncId)
          ? { ...state.payments.get(where.syncId), ...update }
          : create;
        state.payments.set(where.syncId, row);
        return row;
      },
    },
    orderTable: {
      count: async () => 0,
      deleteMany: async ({ where }: any) => {
        state.orderTables = state.orderTables.filter(
          (t) => t.orderId !== where.orderId,
        );
        return { count: 0 };
      },
      createMany: async ({ data }: any) => {
        state.orderTables.push(...data);
        return { count: data.length };
      },
    },
  };

  return client;
}

describe('Entrega 4: Replicación de estado operativo, autoridad de escritura y aislamiento local', () => {
  const SHARED_TOKEN = 'contingency-sync-token-0123456789abcdef0123456789';
  let tempDir: string;
  let herokuApp: INestApplication;
  let herokuEnv: Record<string, string>;
  let herokuPrisma: ReturnType<typeof createInMemoryContingencyPrisma>;

  const adminHeaders = {
    'x-test-role': 'admin',
    'x-test-user': 'francisco',
    'x-test-permissions':
      'settings.read,settings.manage,orders.manage,orders.finalize',
  };

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-authority-test-'));
    herokuPrisma = createInMemoryContingencyPrisma();
    herokuEnv = {
      SYNC_ROLE: 'receiver',
      SYNC_ORIGIN_ID: 'heroku-cloud',
      SYNC_SHARED_TOKEN: SHARED_TOKEN,
      CONTINGENCY_ACTIVATION_ENABLED: 'false',
      POS_ISOLATION_FENCE_FILE: path.join(tempDir, 'heroku-fence.json'),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [
        SyncController,
        ContingencyController,
        SimulatedOperationalOrdersController,
      ],
      providers: [
        SyncConfigService,
        SyncAuthGuard,
        WriteAuthorityService,
        ContingencyReadinessService,
        SyncReceiverService,
        SyncSenderService,
        SyncStatusService,
        {
          provide: ConfigService,
          useValue: { get: (k: string) => herokuEnv[k] },
        },
        { provide: PrismaService, useValue: herokuPrisma },
        { provide: APP_GUARD, useClass: HeaderAuthTestGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: ReadOnlyQueryModeGuard },
        {
          provide: APP_INTERCEPTOR,
          useClass: WriteAuthorityDrainInterceptor,
        },
      ],
    }).compile();

    herokuApp = moduleRef.createNestApplication();
    herokuApp.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await herokuApp.init();
  });

  afterEach(async () => {
    await herokuApp.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('replica catálogo, combos, extras, cocinas, mesas, configs, promociones, turno y pedido abierto resolviendo todas sus dependencias', async () => {
    const nowIso = '2026-12-07T18:00:00.000Z';
    const events = [
      {
        eventId: 'ev-1-kitchen',
        sequenceNumber: 1,
        previousCommittedSequence: null,
        schemaVersion: 1,
        entityType: 'KITCHEN',
        entityId: 'k-cocina-1',
        operation: 'UPSERT',
        entityVersionAt: nowIso,
        businessDate: '2026-12-07',
        payload: {
          id: 'k-cocina-1',
          name: 'Cocina 1',
          isActive: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      },
      {
        eventId: 'ev-2-cat',
        sequenceNumber: 2,
        previousCommittedSequence: 1,
        schemaVersion: 1,
        entityType: 'CATEGORY',
        entityId: 'cat-pizzas',
        operation: 'UPSERT',
        entityVersionAt: nowIso,
        businessDate: '2026-12-07',
        payload: {
          id: 'cat-pizzas',
          label: 'Pizzas',
          icon: 'pizza',
          kitchenId: 'k-cocina-1',
          requiresPreparation: true,
          createdAt: nowIso,
          updatedAt: nowIso,
          deletedAt: null,
          extras: [
            {
              id: 'ext-queso',
              name: 'Queso Extra',
              isActive: true,
              sortOrder: 1,
              createdAt: nowIso,
              updatedAt: nowIso,
              prices: [{ id: 'ep-1', size: 'grande', price: '60.00' }],
            },
          ],
        },
      },
      {
        eventId: 'ev-3-prod-base',
        sequenceNumber: 3,
        previousCommittedSequence: 2,
        schemaVersion: 1,
        entityType: 'PRODUCT',
        entityId: 'prod-pep',
        operation: 'UPSERT',
        entityVersionAt: nowIso,
        businessDate: '2026-12-07',
        payload: {
          id: 'prod-pep',
          categoryId: 'cat-pizzas',
          name: 'Pizza Pepperoni',
          description: 'Clásica',
          hasMultipleSizes: true,
          isCombo: false,
          comboPrice: null,
          isActive: true,
          createdAt: nowIso,
          updatedAt: nowIso,
          deletedAt: null,
          prices: [{ id: 'pp-1', size: 'grande', price: '380.00' }],
          comboGroups: [],
        },
      },
      {
        eventId: 'ev-4-prod-combo',
        sequenceNumber: 4,
        previousCommittedSequence: 3,
        schemaVersion: 1,
        entityType: 'PRODUCT',
        entityId: 'prod-combo-1',
        operation: 'UPSERT',
        entityVersionAt: nowIso,
        businessDate: '2026-12-07',
        payload: {
          id: 'prod-combo-1',
          categoryId: 'cat-pizzas',
          name: 'Combo Amigos',
          description: '2 pizzas',
          hasMultipleSizes: false,
          isCombo: true,
          comboPrice: null,
          isActive: true,
          createdAt: nowIso,
          updatedAt: nowIso,
          deletedAt: null,
          prices: [{ id: 'pp-2', size: 'único', price: '690.00' }],
          comboGroups: [
            {
              id: 'cg-1',
              name: 'Elige tu pizza',
              requiredCount: 2,
              createdAt: nowIso,
              updatedAt: nowIso,
              options: [
                {
                  id: 'cgo-1',
                  itemProductId: 'prod-pep',
                  size: 'grande',
                  extraPrice: '0.00',
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              ],
            },
          ],
        },
      },
      {
        eventId: 'ev-5-mesa',
        sequenceNumber: 5,
        previousCommittedSequence: 4,
        schemaVersion: 1,
        entityType: 'MESA',
        entityId: 'F1-M1',
        operation: 'UPSERT',
        entityVersionAt: nowIso,
        businessDate: '2026-12-07',
        payload: {
          id: 'F1-M1',
          floor: 1,
          number: 1,
          estado: 'OCUPADO',
          isActive: true,
          reservationName: null,
          reservationAmount: null,
          reservationTime: null,
          expirationTime: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      },
      {
        eventId: 'ev-6-cfg-general',
        sequenceNumber: 6,
        previousCommittedSequence: 5,
        schemaVersion: 1,
        entityType: 'APP_CONFIG',
        entityId: 'general_config',
        operation: 'UPSERT',
        entityVersionAt: nowIso,
        businessDate: '2026-12-07',
        payload: {
          id: 'general_config',
          data: { currencyCode: 'NIO', exchangeRate: 36.6 },
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      },
      {
        eventId: 'ev-7-cfg-local-backup-ignored',
        sequenceNumber: 7,
        previousCommittedSequence: 6,
        schemaVersion: 1,
        entityType: 'APP_CONFIG',
        entityId: 'backup_config',
        operation: 'UPSERT',
        entityVersionAt: nowIso,
        businessDate: '2026-12-07',
        payload: {
          id: 'backup_config',
          data: { localPath: 'D:\\Backups' },
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      },
      {
        eventId: 'ev-8-promo',
        sequenceNumber: 8,
        previousCommittedSequence: 7,
        schemaVersion: 1,
        entityType: 'PROMOTION',
        entityId: 'COUPON:NAVIDAD10',
        operation: 'UPSERT',
        entityVersionAt: nowIso,
        businessDate: '2026-12-07',
        payload: {
          kind: 'COUPON',
          syncKey: 'NAVIDAD10',
          code: 'NAVIDAD10',
          discountType: 'PORCENTAJE',
          discountValue: '10',
          maxUses: 100,
          currentUses: 4,
          manualStatus: 'ACTIVO',
          expiresDate: '2027-01-15T05:59:59.000Z',
          createdAt: nowIso,
          updatedAt: nowIso,
          deletedAt: null,
        },
      },
      {
        eventId: 'ev-9-shift',
        sequenceNumber: 9,
        previousCommittedSequence: 8,
        schemaVersion: 1,
        entityType: 'SHIFT',
        entityId: 'shift-open-1',
        operation: 'UPSERT',
        entityVersionAt: nowIso,
        businessDate: '2026-12-07',
        payload: {
          id: 'shift-open-1',
          startTime: nowIso,
          endTime: null,
          openingAmount: '1500.00',
          closingAmount: null,
          cashSales: '0.00',
          cardSales: '0.00',
          appSales: '0.00',
          totalSales: '0.00',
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
          notes: null,
          cashierId: 'u-cajero-1',
          cashRegisterSnapshotName: 'Caja 1',
          cashierSnapshotName: 'Ana López',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      },
      {
        eventId: 'ev-10-open-order',
        sequenceNumber: 10,
        previousCommittedSequence: 9,
        schemaVersion: 1,
        entityType: 'ORDER',
        entityId: 'ord-active-mesa-1',
        operation: 'UPSERT',
        entityVersionAt: nowIso,
        businessDate: '2026-12-07',
        payload: {
          id: 'ord-active-mesa-1',
          subTotal: '380.00',
          discountAmount: '0.00',
          taxAmount: '57.00',
          total: '437.00',
          status: 'PREPARING',
          timestamp: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
          paidAt: null,
          orderType: 'LOCAL',
          isSentToKitchen: true,
          customerTendered: null,
          deliveryChange: null,
          kitchenReadyAt: null,
          deliveryStartedAt: null,
          deliveredAt: null,
          deliverySlaAlertedAt: null,
          cashierId: 'u-cajero-1',
          cashierSnapshotName: 'Ana López',
          waiterId: null,
          waiterSnapshotName: 'Luis Mesero',
          driverId: null,
          customerId: null,
          customerSnapshotName: 'Mesa 1',
          customerPhoneSnapshot: null,
          customerAddress: null,
          shiftId: 'shift-open-1',
          parentOrderId: null,
          splitAccountName: null,
          splitMode: null,
          couponConsumptionRecorded: false,
          pendingCertificateSerials: null,
          cuponCode: null,
          discountSyncId: null,
          happyHourSyncId: null,
          invoiceCorrelativoId: null,
          invoiceDocumentType: null,
          invoiceResolutionNumber: null,
          invoicePrefix: null,
          invoiceIssuedNumber: null,
          invoiceNumber: null,
          invoiceIssuedAt: null,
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
          linkedTableIds: ['F1-M1'],
          items: [
            {
              syncId: 'item-sync-1',
              productId: 'prod-pep',
              name: 'Pizza Pepperoni',
              price: '380.00',
              size: 'grande',
              quantity: 1,
              note: null,
              kitchenModifiers: null,
              giftQuantity: 0,
              giftReason: null,
              splitTransferredFromParent: null,
              isSentToKitchen: true,
              sentAt: nowIso,
              kitchenStatus: 'PREPARING',
              requiresPreparation: true,
              kitchenId: 'k-cocina-1',
              isCombo: false,
              comboSelections: null,
              createdAt: nowIso,
              updatedAt: nowIso,
              extras: [],
            },
          ],
          payments: [],
        },
      },
    ];

    const syncRes = await request(herokuApp.getHttpServer())
      .post('/sync/batches')
      .set('Authorization', `Bearer ${SHARED_TOKEN}`)
      .send({
        contractVersion: SYNC_CONTRACT_VERSION,
        originId: 'local-primary',
        generation: 1,
        sentAt: nowIso,
        events,
      })
      .expect(200);

    expect(syncRes.body.confirmedEventIds).toHaveLength(10);
    expect(syncRes.body.rejectedEvents).toEqual([]);
    expect(herokuPrisma._state.appConfigs.has('general_config')).toBe(true);
    expect(herokuPrisma._state.appConfigs.has('backup_config')).toBe(false);

    const readinessRes = await request(herokuApp.getHttpServer())
      .get('/contingency/readiness')
      .set(adminHeaders)
      .expect(200);

    expect(readinessRes.body.readyForContingencyOrders).toBe(true);
    expect(readinessRes.body.blockingIssues).toEqual([]);
    expect(readinessRes.body.catalogAndRouting).toMatchObject({
      activeKitchensCount: 1,
      activeCategoriesCount: 1,
      activeProductsCount: 2,
      activeCombosCount: 1,
      activeMesasCount: 1,
      unresolvedCategoriesRequiringKitchen: [],
    });
    expect(readinessRes.body.activeOperationsDependencies).toMatchObject({
      openOrdersCount: 1,
      openShiftId: 'shift-open-1',
      ordersWithUnresolvedKitchen: [],
      ordersWithUnresolvedShift: [],
      ordersWithUnresolvedTables: [],
    });
  });

  it('mantiene desactivada por defecto la contingencia (Orden 4), exige aislamiento confirmado, valida correlativos sin solapamiento y protege entidades inciertas', async () => {
    // 1. Por defecto CONTINGENCY_ACTIVATION_ENABLED=false -> bloqueado con 403
    const disabledRes = await request(herokuApp.getHttpServer())
      .post('/contingency/activate-heroku')
      .set(adminHeaders)
      .send({
        incidentReason: 'Prueba anticipada',
        isolationMethod: 'PHYSICAL_POWER_OFF_ATTESTED',
        attestedLocalPoweredOffOrServiceDisabled: true,
      })
      .expect(403);
    expect(disabledRes.body.code).toBe('CONTINGENCY_FEATURE_DISABLED');

    // Habilitamos bandera de simulacro
    herokuEnv.CONTINGENCY_ACTIVATION_ENABLED = 'true';

    // 2. Sin confirmar aislamiento local -> Heroku permanece en read_only_query (400)
    const unisolatedRes = await request(herokuApp.getHttpServer())
      .post('/contingency/activate-heroku')
      .set(adminHeaders)
      .send({
        incidentReason: 'Se cortó comunicación',
        isolationMethod: 'PHYSICAL_POWER_OFF_ATTESTED',
        attestedLocalPoweredOffOrServiceDisabled: false,
      })
      .expect(400);
    expect(unisolatedRes.body.code).toBe('LOCAL_ISOLATION_NOT_CONFIRMED');

    const statusStillQuery = await request(herokuApp.getHttpServer())
      .get('/contingency/status')
      .set(adminHeaders)
      .expect(200);
    expect(statusStillQuery.body.operationalMode).toBe('read_only_query');

    // Sembrar correlativo local FAC- (1..1000) y uno solapado FAC- (500..1500) + uno seguro CONT- (1..500)
    const expFuture = new Date('2027-06-30T23:59:59.000Z');
    herokuPrisma._state.correlativos.set('corr-local', {
      id: 'corr-local',
      documentType: 'FACTURA',
      resolutionNumber: 'DGI-LOCAL-1',
      prefix: 'FAC-',
      startNumber: 1,
      endNumber: 1000,
      currentNumber: 105,
      issueDate: new Date('2026-01-01T00:00:00.000Z'),
      expirationDate: expFuture,
      status: 'ACTIVO',
    });
    herokuPrisma._state.correlativos.set('corr-overlap', {
      id: 'corr-overlap',
      documentType: 'FACTURA',
      resolutionNumber: 'DGI-BAD',
      prefix: 'FAC-',
      startNumber: 500,
      endNumber: 1500,
      currentNumber: 500,
      issueDate: new Date('2026-01-01T00:00:00.000Z'),
      expirationDate: expFuture,
      status: 'RESERVADO',
    });
    herokuPrisma._state.correlativos.set('corr-cont-safe', {
      id: 'corr-cont-safe',
      documentType: 'FACTURA',
      resolutionNumber: 'DGI-CONT-2026',
      prefix: 'CONT-',
      startNumber: 1,
      endNumber: 500,
      currentNumber: 1,
      issueDate: new Date('2026-01-01T00:00:00.000Z'),
      expirationDate: expFuture,
      status: 'RESERVADO',
    });

    // Sembrar pedido abierto en mesa F1-M3 antes del apagón brusco
    herokuPrisma._state.orders.set('ord-open-m3', {
      id: 'ord-open-m3',
      status: 'PREPARING',
      shiftId: 'shift-1',
    });
    herokuPrisma._state.orderTables.push({
      orderId: 'ord-open-m3',
      tableId: 'F1-M3',
    });

    // 3. Intentar habilitar facturación con correlativo solapado -> rechazado con 409
    const overlapRes = await request(herokuApp.getHttpServer())
      .post('/contingency/activate-heroku')
      .set(adminHeaders)
      .send({
        incidentReason: 'Apagón servidor local',
        isolationMethod: 'PHYSICAL_POWER_OFF_ATTESTED',
        attestedLocalPoweredOffOrServiceDisabled: true,
        allowedOperations: {
          orders: true,
          payments: true,
          invoicing: true,
        },
        contingencyCorrelativoId: 'corr-overlap',
      })
      .expect(409);
    expect(overlapRes.body.code).toBe('CONTINGENCY_CORRELATIVO_OVERLAP_RISK');

    // El rango que usa el local no sirve aunque no se cruce con otro: puede tener ventas sin enviar
    herokuPrisma._state.correlativos.delete('corr-overlap');
    const localRangeRes = await request(herokuApp.getHttpServer())
      .post('/contingency/activate-heroku')
      .set(adminHeaders)
      .send({
        incidentReason: 'Apagón servidor local',
        isolationMethod: 'PHYSICAL_POWER_OFF_ATTESTED',
        attestedLocalPoweredOffOrServiceDisabled: true,
        allowedOperations: { orders: true, payments: true, invoicing: true },
        contingencyCorrelativoId: 'corr-local',
      })
      .expect(409);
    expect(localRangeRes.body.reasonCode).toBe('CORRELATIVO_NOT_RESERVED');

    // 4. Activar contingencia solo para pedidos y cocina (facturación bloqueada por defecto)
    const activatedRes = await request(herokuApp.getHttpServer())
      .post('/contingency/activate-heroku')
      .set(adminHeaders)
      .send({
        incidentReason: 'Apagón físico confirmado del servidor local',
        isolationMethod: 'PHYSICAL_POWER_OFF_ATTESTED',
        attestedLocalPoweredOffOrServiceDisabled: true,
        allowedOperations: {
          orders: true,
          kitchen: true,
          cash: true,
          payments: false,
          invoicing: false,
        },
      })
      .expect(200);

    expect(activatedRes.body.operationalMode).toBe('contingency');
    expect(activatedRes.body.generation).toBe(2);
    expect(activatedRes.body.uncertainTableIds).toContain('F1-M3');

    // 5. Operar en mesa nueva F1-M8 funciona, pero operar en mesa incierta F1-M3 exige revisión previa (409)
    await request(herokuApp.getHttpServer())
      .post('/orders')
      .set(adminHeaders)
      .send({ linkedTables: ['F1-M8'] })
      .expect(201);

    const uncertainBlocked = await request(herokuApp.getHttpServer())
      .post('/orders')
      .set(adminHeaders)
      .send({ linkedTables: ['F1-M3'] })
      .expect(409);
    expect(uncertainBlocked.body.code).toBe(
      'ENTITY_MARKED_FOR_CONTINGENCY_REVIEW',
    );

    // Revisar y liberar mesa F1-M3
    await request(herokuApp.getHttpServer())
      .post('/contingency/clear-uncertain-entity')
      .set(adminHeaders)
      .send({
        entityType: 'MESA',
        entityId: 'F1-M3',
        reviewNotes: 'Verificada comanda impresa en cocina; sin cobro pendiente',
      })
      .expect(200);

    await request(herokuApp.getHttpServer())
      .post('/orders')
      .set(adminHeaders)
      .send({ linkedTables: ['F1-M3'] })
      .expect(201);

    // 6. Intentar cobrar/emitir factura mientras invoicing=false -> bloqueado con 403
    const finalizeBlocked = await request(herokuApp.getHttpServer())
      .patch('/orders/ord-open-m3/finalize')
      .set(adminHeaders)
      .send({})
      .expect(403);
    expect(finalizeBlocked.body.code).toBe('CONTINGENCY_CAPABILITY_DISABLED');
  });

  it('aísla el servidor local drenando escrituras en curso, persiste el bloqueo tras reiniciar y bloquea reinicios sin internet hasta verificación', async () => {
    const localFenceFile = path.join(tempDir, 'local-fence.json');
    const localPrisma = createInMemoryContingencyPrisma();
    localPrisma._state.outbox.push({ sequenceNumber: 108n });

    const localEnv: Record<string, string> = {
      SYNC_ROLE: 'sender',
      SYNC_ORIGIN_ID: 'local-primary',
      SYNC_REMOTE_URL: 'https://pizzatogo-api-251c474a771e.herokuapp.com',
      SYNC_SHARED_TOKEN: SHARED_TOKEN,
      POS_ISOLATION_FENCE_FILE: localFenceFile,
    };
    const localSyncConfig = new SyncConfigService({
      get: (k: string) => localEnv[k],
    } as never);
    const localAuthority = new WriteAuthorityService(
      localPrisma as never,
      localSyncConfig,
    );
    await localAuthority.initializeAuthorityOnStartup({
      remoteProbeFn: async () => ({
        operationalMode: 'read_only_query',
        activeOriginId: null,
        generation: 1,
      }),
    });

    expect(localAuthority.getOperationalMode()).toBe('local');
    expect(localAuthority.canExecuteAutomatedMutations()).toBe(true);

    // Simular escritura en vuelo mientras se solicita aislar el servidor local
    const releaseInFlight = localAuthority.beginInFlightWrite();
    let fenceResolved = false;
    const fencePromise = localAuthority
      .fenceLocalServer({
        actorUsername: 'francisco',
        reason: 'Paso controlado a contingencia',
      })
      .then((res) => {
        fenceResolved = true;
        return res;
      });

    // Mientras drena, cualquier operación nueva recibe 503 SERVER_AUTHORITY_TRANSITIONING
    expect(() =>
      localAuthority.assertHttpWriteAuthorized({
        method: 'POST',
        path: '/orders',
      }),
    ).toThrow(/cerrando su período de escritura/i);
    expect(fenceResolved).toBe(false);

    // Termina la escritura en curso -> se completa el drenaje y se sella secuencia 108
    releaseInFlight();
    const fencedResult = await fencePromise;
    expect(fencedResult.drainedCleanly).toBe(true);
    expect(fencedResult.finalCommittedSequence).toBe(108);
    expect(fs.existsSync(localFenceFile)).toBe(true);

    // Simular REINICIO del equipo local: una terminal apuntando a local recibe rechazo 403 antes de cualquier efecto
    const rebootedLocalAuthority = new WriteAuthorityService(
      localPrisma as never,
      localSyncConfig,
    );
    await rebootedLocalAuthority.initializeAuthorityOnStartup({
      skipRemoteProbe: false,
    });
    expect(rebootedLocalAuthority.getOperationalMode()).toBe('fenced_isolated');
    expect(rebootedLocalAuthority.canExecuteAutomatedMutations()).toBe(false);
    expect(() =>
      rebootedLocalAuthority.assertHttpWriteAuthorized({
        method: 'POST',
        path: '/orders',
      }),
    ).toThrow(/aislado para contingencia/i);

    // Escenario adicional: equipo local sin fence previo que REINICIA con internet cortado -> autoridad incierta (503)
    const offlineRebootPrisma = createInMemoryContingencyPrisma();
    const offlineFenceFile = path.join(tempDir, 'offline-fence.json');
    const offlineSyncConfig = new SyncConfigService({
      get: (k: string) =>
        k === 'POS_ISOLATION_FENCE_FILE' ? offlineFenceFile : localEnv[k],
    } as never);
    const offlineRebootAuthority = new WriteAuthorityService(
      offlineRebootPrisma as never,
      offlineSyncConfig,
    );
    await offlineRebootAuthority.initializeAuthorityOnStartup({
      remoteProbeFn: async () => {
        throw new Error('ENETUNREACH');
      },
    });
    expect(offlineRebootAuthority.getOperationalMode()).toBe(
      'uncertain_blocked',
    );
    expect(offlineRebootAuthority.canExecuteAutomatedMutations()).toBe(false);
    expect(() =>
      offlineRebootAuthority.assertHttpWriteAuthorized({
        method: 'POST',
        path: '/orders',
      }),
    ).toThrow(/reinició sin conectividad/i);

    // El responsable verifica que Heroku no se activó y confirma la autoridad local
    const confirmedSnap =
      await offlineRebootAuthority.confirmLocalAuthorityAfterUncertainReboot({
        actorUsername: 'francisco',
        reason: 'Corte de fibra del proveedor; Heroku sigue en modo consulta',
        attestedHerokuNotInContingency: true,
      });
    expect(confirmedSnap.operationalMode).toBe('local');
    expect(() =>
      offlineRebootAuthority.assertHttpWriteAuthorized({
        method: 'POST',
        path: '/orders',
      }),
    ).not.toThrow();
  });
});
