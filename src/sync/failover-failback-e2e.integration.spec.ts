import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  Body,
  CanActivate,
  ConflictException,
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
import { Prisma, SyncOutboxStatus } from '@prisma/client';
import request from 'supertest';
import { AppController } from '../app.controller';
import { AppService } from '../app.service';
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
import { PaymentMethodDto } from '../orders/dto/payment-method.dto';
import {
  assertExternalPaymentReferencesNotDuplicated,
  computePaymentAttemptFingerprint,
  lookupAndValidatePaymentAttempt,
  recordPaymentAttemptIfSupported,
} from '../orders/validators/payment-attempt.validator';
import { PrismaService } from '../prisma/prisma.service';
import { ContingencyController } from './controllers/contingency.controller';
import { SyncController } from './controllers/sync.controller';
import { SyncAuthGuard } from './guards/sync-auth.guard';
import { ContingencyReadinessService } from './services/contingency-readiness.service';
import {
  ContingencyRecoveryService,
  type SyncOutboxExportResponseDto,
} from './services/contingency-recovery.service';
import { SyncConfigService } from './services/sync-config.service';
import { SyncOutboxWriterService } from './services/sync-outbox-writer.service';
import { SyncReceiverService } from './services/sync-receiver.service';
import { SyncSenderService } from './services/sync-sender.service';
import { SyncStatusService } from './services/sync-status.service';
import { WriteAuthorityService } from './services/write-authority.service';

const SHARED_SYNC_TOKEN = 'sync_secret_token_failover_e2e_32_chars_minimum';

@Injectable()
class HeaderAuthGuard implements CanActivate {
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
      id: req.headers['x-test-userid'] || 'u-admin-1',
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
class SimulatedTerminalOrdersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outboxWriter: SyncOutboxWriterService,
    private readonly writeAuthority: WriteAuthorityService,
  ) {}

  @Post()
  @Roles(UserRoleDto.admin, UserRoleDto.cajero)
  @Permissions('orders.manage')
  async createOrder(@Body() body: Record<string, any>) {
    const tableIds: string[] = Array.isArray(body.linkedTables)
      ? body.linkedTables
      : [];
    this.writeAuthority.assertEntitiesNotMarkedUncertain({
      tableIds,
      shiftId: typeof body.shiftId === 'string' ? body.shiftId : null,
    });

    const id = String(body.id ?? `ord-${randomUUID()}`);
    const now = new Date();
    const status = String(body.status ?? 'PENDING').toUpperCase();
    const total = new Prisma.Decimal(Number(body.total ?? 100));
    const invoiceNumber =
      typeof body.invoiceNumber === 'string' ? body.invoiceNumber : null;
    const invoiceCorrelativoId =
      typeof body.invoiceCorrelativoId === 'string'
        ? body.invoiceCorrelativoId
        : null;
    const invoiceIssuedNumber =
      typeof body.invoiceIssuedNumber === 'number'
        ? body.invoiceIssuedNumber
        : null;

    await this.prisma.$transaction(async (tx) => {
      await (tx as any).order.upsert({
        where: { id },
        create: {
          id,
          status,
          orderType: 'LOCAL',
          total,
          subTotal: total,
          discountAmount: new Prisma.Decimal(0),
          taxAmount: new Prisma.Decimal(0),
          timestamp: now,
          createdAt: now,
          updatedAt: now,
          paidAt: status === 'PAID' ? now : null,
          shiftId: body.shiftId ?? null,
          invoiceNumber,
          invoiceCorrelativoId,
          invoiceIssuedNumber,
          isSentToKitchen: false,
        },
        update: {
          status,
          total,
          updatedAt: now,
          paidAt: status === 'PAID' ? now : null,
          invoiceNumber,
          invoiceCorrelativoId,
          invoiceIssuedNumber,
        },
      });

      await (tx as any).orderTable.deleteMany({ where: { orderId: id } });
      if (tableIds.length > 0 && status !== 'PAID' && status !== 'CANCELLED') {
        await (tx as any).orderTable.createMany({
          data: tableIds.map((tableId) => ({ orderId: id, tableId })),
        });
      }

      if (Array.isArray(body.payments)) {
        for (const p of body.payments) {
          await (tx as any).payment.upsert({
            where: { syncId: p.syncId ?? `pay-${randomUUID()}` },
            create: {
              syncId: p.syncId ?? `pay-${randomUUID()}`,
              orderId: id,
              method: String(p.method ?? 'EFECTIVO').toUpperCase(),
              amount: new Prisma.Decimal(Number(p.amount ?? body.total ?? 100)),
              currency: p.currency ?? 'NIO',
              originalAmount: new Prisma.Decimal(
                Number(p.originalAmount ?? p.amount ?? body.total ?? 100),
              ),
              reference: p.reference ?? null,
              createdAt: now,
            },
            update: {},
          });
        }
      }

      await this.outboxWriter.recordOrderById(
        tx,
        id,
        status === 'PAID' ? 'FINALIZE' : 'UPSERT',
      );
    });

    return { id, status, invoiceNumber, linkedTables: tableIds };
  }

  @Patch(':id/finalize')
  @Roles(UserRoleDto.admin, UserRoleDto.cajero)
  @Permissions('orders.finalize')
  async finalizeWithAttempt(
    @Param('id') id: string,
    @Body()
    body: {
      paymentAttemptId?: string;
      expectedUpdatedAt?: string;
      invoiceNumber?: string;
      payments?: Array<{
        method: PaymentMethodDto;
        amount: number;
        currency?: string;
        reference?: string;
      }>;
    },
  ) {
    const fingerprint = body.paymentAttemptId
      ? computePaymentAttemptFingerprint({
          operation: 'FINALIZE',
          targetOrderId: id,
          payments: body.payments,
        })
      : undefined;

    if (body.paymentAttemptId && fingerprint) {
      const prior = await lookupAndValidatePaymentAttempt(this.prisma, {
        attemptId: body.paymentAttemptId,
        expectedOperation: 'FINALIZE',
        targetOrderId: id,
        requestFingerprint: fingerprint,
      });
      if (prior) {
        const recovered = await (this.prisma as any).order.findUnique({
          where: { id: prior.resultOrderId },
        });
        return {
          id: recovered.id,
          status: recovered.status,
          invoiceNumber: recovered.invoiceNumber,
          recoveredFromAttempt: true,
        };
      }
    }

    const current = await (this.prisma as any).order.findUnique({
      where: { id },
    });
    if (
      body.expectedUpdatedAt &&
      current.updatedAt.toISOString() !== body.expectedUpdatedAt
    ) {
      throw new ConflictException(
        'La orden cambió. Actualiza el pedido antes de cobrar.',
      );
    }

    await assertExternalPaymentReferencesNotDuplicated(this.prisma, {
      payments: body.payments,
      allowedOrderIds: [id],
    });

    const now = new Date(current.updatedAt.getTime() + 1000);
    const issuedInvoice =
      body.invoiceNumber ?? `FAC-AUTO-${String(Date.now()).slice(-5)}`;

    await this.prisma.$transaction(async (tx) => {
      await (tx as any).order.update({
        where: { id },
        data: {
          status: 'PAID',
          paidAt: now,
          updatedAt: now,
          invoiceNumber: issuedInvoice,
        },
      });
      for (const p of body.payments ?? []) {
        await (tx as any).payment.upsert({
          where: { syncId: `pay-${randomUUID()}` },
          create: {
            syncId: `pay-${randomUUID()}`,
            orderId: id,
            method: String(p.method).toUpperCase(),
            amount: new Prisma.Decimal(p.amount),
            currency: p.currency ?? 'NIO',
            originalAmount: new Prisma.Decimal(p.amount),
            reference: p.reference ?? null,
          },
          update: {},
        });
      }
      if (body.paymentAttemptId && fingerprint) {
        await recordPaymentAttemptIfSupported(tx, {
          attemptId: body.paymentAttemptId,
          operation: 'FINALIZE',
          targetOrderId: id,
          resultOrderId: id,
          invoiceNumber: issuedInvoice,
          actorUserId: 'u-cajero-1',
          requestFingerprint: fingerprint,
          payments: body.payments,
        });
      }
    });

    return {
      id,
      status: 'PAID',
      invoiceNumber: issuedInvoice,
      recoveredFromAttempt: false,
    };
  }
}

function createFullInMemoryPosNodeStore() {
  let seqCounter = 0n;
  let numericId = 1;

  const state = {
    authority: null as Record<string, any> | null,
    transitions: [] as Array<Record<string, any>>,
    outbox: new Map<string, any>(),
    receipts: new Map<string, any>(),
    checkpoints: new Map<string, any>(),
    versions: new Map<string, any>(),
    paymentAttempts: new Map<string, any>(),
    reconciliationItems: new Map<string, any>(),
    correlativos: new Map<string, any>(),
    shifts: new Map<string, any>(),
    mesas: new Map<string, any>(),
    orders: new Map<string, any>(),
    orderItems: new Map<string, any>(),
    payments: new Map<string, any>(),
    orderTables: [] as Array<{ orderId: string; tableId: string }>,
    kitchens: new Map<string, any>(),
    categories: new Map<string, any>(),
    products: new Map<string, any>(),
    appConfigs: new Map<string, any>(),
  };

  const buildHydratedOrder = (raw: any) => {
    if (!raw) return null;
    return {
      ...raw,
      items: [...state.orderItems.values()]
        .filter((it) => it.orderId === raw.id)
        .map((it) => ({ ...it, extras: [] })),
      payments: [...state.payments.values()].filter((p) => p.orderId === raw.id),
      linkedTables: state.orderTables
        .filter((lt) => lt.orderId === raw.id)
        .map((lt) => ({ orderId: lt.orderId, tableId: lt.tableId })),
      customer: null,
      cupon: null,
      discount: null,
      happyHour: null,
    };
  };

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

    paymentAttempt: {
      findUnique: async ({ where }: any) =>
        state.paymentAttempts.get(where.attemptId) ?? null,
      create: async ({ data }: any) => {
        const record = { ...data, createdAt: new Date() };
        state.paymentAttempts.set(data.attemptId, record);
        return record;
      },
    },

    reconciliationItem: {
      findUnique: async ({ where }: any) => {
        if (where.id) return state.reconciliationItems.get(where.id) ?? null;
        if (where.outboxEventId) {
          return (
            [...state.reconciliationItems.values()].find(
              (item) => item.outboxEventId === where.outboxEventId,
            ) ?? null
          );
        }
        return null;
      },
      count: async ({ where }: any = {}) =>
        [...state.reconciliationItems.values()].filter((item) => {
          if (!where?.status) return true;
          if (typeof where.status === 'string') return item.status === where.status;
          if (where.status.not) return item.status !== where.status.not;
          return true;
        }).length,
      findMany: async ({ where }: any = {}) =>
        [...state.reconciliationItems.values()]
          .filter((item) => {
            if (where?.status) {
              if (typeof where.status === 'string' && item.status !== where.status) {
                return false;
              }
              if (where.status.not && item.status === where.status.not) {
                return false;
              }
            }
            if (where?.originId && item.originId !== where.originId) return false;
            return true;
          })
          .sort((a, b) => Number(a.sequenceNumber - b.sequenceNumber)),
      create: async ({ data }: any) => {
        const now = new Date();
        const row = {
          id: data.id ?? `recon-${randomUUID()}`,
          outboxEventId: data.outboxEventId ?? null,
          resolutionAction: null,
          resolutionNotes: null,
          resolvedBy: null,
          resolvedAt: null,
          createdAt: now,
          updatedAt: now,
          ...data,
        };
        state.reconciliationItems.set(row.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const cur = state.reconciliationItems.get(where.id);
        const next = { ...cur, ...data, updatedAt: new Date() };
        state.reconciliationItems.set(where.id, next);
        return next;
      },
    },

    syncOutboxEvent: {
      create: async ({ data }: any) => {
        seqCounter += 1n;
        const now = new Date(Date.now() - 500);
        const row = {
          id: data.id ?? randomUUID(),
          sequenceNumber: seqCounter,
          status: data.status ?? SyncOutboxStatus.PENDING,
          attempts: 0,
          nextRetryAt: now,
          lastAttemptAt: null,
          lastError: null,
          confirmedAt: null,
          createdAt: now,
          updatedAt: now,
          ...data,
        };
        state.outbox.set(row.id, row);
        return row;
      },
      count: async ({ where }: any = {}) =>
        [...state.outbox.values()].filter((row) => {
          if (where?.status?.in && !where.status.in.includes(row.status)) {
            return false;
          }
          if (typeof where?.status === 'string' && row.status !== where.status) {
            return false;
          }
          return true;
        }).length,
      findFirst: async ({ where, orderBy }: any = {}) => {
        const filtered = [...state.outbox.values()].filter((row) => {
          if (where?.originId && row.originId !== where.originId) return false;
          if (where?.generation !== undefined && row.generation !== where.generation) {
            return false;
          }
          if (where?.sequenceNumber?.lt !== undefined) {
            if (!(row.sequenceNumber < where.sequenceNumber.lt)) return false;
          }
          return true;
        });
        filtered.sort((a, b) =>
          orderBy?.sequenceNumber === 'desc'
            ? Number(b.sequenceNumber - a.sequenceNumber)
            : Number(a.sequenceNumber - b.sequenceNumber),
        );
        return filtered[0] ?? null;
      },
      findMany: async ({ where, take }: any = {}) => {
        const filtered = [...state.outbox.values()].filter((row) => {
          if (where?.originId && row.originId !== where.originId) return false;
          if (typeof where?.generation === 'number' && row.generation !== where.generation) {
            return false;
          }
          if (where?.generation?.lte !== undefined && row.generation > where.generation.lte) {
            return false;
          }
          if (typeof where?.status === 'string' && row.status !== where.status) {
            return false;
          }
          if (where?.sequenceNumber?.gt !== undefined) {
            if (!(row.sequenceNumber > where.sequenceNumber.gt)) return false;
          }
          if (Array.isArray(where?.OR)) {
            const matchesOr = where.OR.some((cond: any) => {
              if (cond.sequenceNumber?.gt !== undefined) {
                return row.sequenceNumber > cond.sequenceNumber.gt;
              }
              if (cond.status?.not !== undefined) {
                return row.status !== cond.status.not;
              }
              return false;
            });
            if (!matchesOr) return false;
          }
          return true;
        });
        filtered.sort((a, b) => Number(a.sequenceNumber - b.sequenceNumber));
        return typeof take === 'number' ? filtered.slice(0, take) : filtered;
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const [id, row] of state.outbox.entries()) {
          const matchId =
            (where?.id?.in && where.id.in.includes(id)) ||
            (typeof where?.id === 'string' && where.id === id);
          if (matchId) {
            state.outbox.set(id, { ...row, ...data, updatedAt: new Date() });
            count += 1;
          }
        }
        return { count };
      },
      update: async ({ where, data }: any) => {
        const row = state.outbox.get(where.id);
        const next = { ...row, ...data, updatedAt: new Date() };
        state.outbox.set(where.id, next);
        return next;
      },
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
    },

    syncOriginCheckpoint: {
      findUnique: async ({ where }: any) => {
        const key = `${where.originId_generation.originId}:${where.originId_generation.generation}`;
        return state.checkpoints.get(key) ?? null;
      },
      findFirst: async () => {
        const all = [...state.checkpoints.values()];
        all.sort((a, b) => b.generation - a.generation);
        return all[0] ?? null;
      },
      findMany: async ({ where }: any = {}) =>
        [...state.checkpoints.values()].filter((cp) =>
          where?.originId ? cp.originId === where.originId : true,
        ),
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
              createdAt: new Date(),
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

    correlativo: {
      findUnique: async ({ where }: any) =>
        state.correlativos.get(where.id) ?? null,
      findFirst: async ({ where }: any = {}) =>
        [...state.correlativos.values()].find(
          (c) => (!where.status || c.status === where.status),
        ) ?? null,
      findMany: async () => [...state.correlativos.values()],
      update: async ({ where, data }: any) => {
        const next = { ...state.correlativos.get(where.id), ...data };
        state.correlativos.set(where.id, next);
        return next;
      },
      upsert: async ({ where, create, update }: any) => {
        const next = state.correlativos.has(where.id)
          ? { ...state.correlativos.get(where.id), ...update }
          : create;
        state.correlativos.set(where.id, next);
        return next;
      },
    },

    shift: {
      findUnique: async ({ where }: any) => state.shifts.get(where.id) ?? null,
      findFirst: async ({ where }: any = {}) =>
        [...state.shifts.values()].find(
          (s) => (!where.status || s.status === where.status),
        ) ?? null,
      findMany: async ({ where }: any = {}) =>
        [...state.shifts.values()].filter((s) =>
          where?.status ? s.status === where.status : true,
        ),
      count: async ({ where }: any = {}) =>
        [...state.shifts.values()].filter((s) =>
          where?.status ? s.status === where.status : true,
        ).length,
      upsert: async ({ where, create, update }: any) => {
        const next = state.shifts.has(where.id)
          ? { ...state.shifts.get(where.id), ...update }
          : create;
        state.shifts.set(where.id, next);
        return next;
      },
    },

    mesa: {
      findMany: async () => [...state.mesas.values()],
      count: async ({ where }: any = {}) =>
        [...state.mesas.values()].filter((m) =>
          where?.estado ? m.estado === where.estado : true,
        ).length,
      upsert: async ({ where, create, update }: any) => {
        const next = state.mesas.has(where.id)
          ? { ...state.mesas.get(where.id), ...update }
          : create;
        state.mesas.set(where.id, next);
        return next;
      },
      updateMany: async ({ where, data }: any) => {
        const cur = state.mesas.get(where.id);
        if (cur) {
          state.mesas.set(where.id, { ...cur, ...data });
          return { count: 1 };
        }
        return { count: 0 };
      },
    },

    order: {
      findUnique: async ({ where }: any) =>
        buildHydratedOrder(state.orders.get(where.id) ?? null),
      findFirst: async ({ where }: any = {}) => {
        for (const ord of state.orders.values()) {
          if (where.invoiceNumber && ord.invoiceNumber === where.invoiceNumber) {
            return buildHydratedOrder(ord);
          }
        }
        return null;
      },
      count: async ({ where }: any = {}) =>
        [...state.orders.values()].filter((ord) => {
          if (where?.id?.not && ord.id === where.id.not) return false;
          if (typeof where?.status === 'string' && ord.status !== where.status) {
            return false;
          }
          if (
            where?.status?.notIn &&
            where.status.notIn.includes(ord.status)
          ) {
            return false;
          }
          if (where?.linkedTables?.some?.tableId) {
            const target = where.linkedTables.some.tableId;
            const linked = state.orderTables
              .filter((lt) => lt.orderId === ord.id)
              .map((lt) => lt.tableId);
            if (!linked.includes(target)) return false;
          }
          return true;
        }).length,
      findMany: async ({ where }: any = {}) =>
        [...state.orders.values()]
          .filter((ord) => {
            if (where?.id?.not && ord.id === where.id.not) return false;
            if (typeof where?.status === 'string' && ord.status !== where.status) {
              return false;
            }
            if (
              where?.status?.notIn &&
              where.status.notIn.includes(ord.status)
            ) {
              return false;
            }
            if (where?.invoiceNumber?.not === null && !ord.invoiceNumber) {
              return false;
            }
            if (
              typeof where?.invoiceNumber === 'string' &&
              ord.invoiceNumber !== where.invoiceNumber
            ) {
              return false;
            }
            if (where?.linkedTables?.some?.tableId?.in) {
              const wanted: string[] = where.linkedTables.some.tableId.in;
              const linked = state.orderTables
                .filter((lt) => lt.orderId === ord.id)
                .map((lt) => lt.tableId);
              if (!linked.some((t) => wanted.includes(t))) return false;
            }
            return true;
          })
          .map((ord) => buildHydratedOrder(ord)),
      upsert: async ({ where, create, update }: any) => {
        const next = state.orders.has(where.id)
          ? { ...state.orders.get(where.id), ...update }
          : { ...create };
        state.orders.set(where.id, next);
        return buildHydratedOrder(next);
      },
      update: async ({ where, data }: any) => {
        const cur = state.orders.get(where.id);
        const { linkedTables, ...scalarData } = data;
        if (linkedTables?.deleteMany) {
          state.orderTables = state.orderTables.filter(
            (lt) => lt.orderId !== where.id,
          );
        }
        const next = { ...cur, ...scalarData };
        state.orders.set(where.id, next);
        return buildHydratedOrder(next);
      },
    },

    orderItem: {
      findMany: async ({ where }: any = {}) =>
        [...state.orderItems.values()].filter((it) =>
          where?.orderId ? it.orderId === where.orderId : true,
        ),
      deleteMany: async () => ({ count: 0 }),
      upsert: async ({ where, create, update }: any) => {
        const prev = state.orderItems.get(where.syncId);
        const next = prev
          ? { ...prev, ...update }
          : { id: numericId++, ...create };
        state.orderItems.set(where.syncId, next);
        return next;
      },
    },

    orderItemExtra: {
      deleteMany: async () => ({ count: 0 }),
      upsert: async ({ create }: any) => create,
    },

    payment: {
      findFirst: async ({ where }: any = {}) => {
        for (const p of state.payments.values()) {
          if (where.method && p.method !== where.method) continue;
          const refEq = where.reference?.equals;
          if (
            refEq &&
            String(p.reference ?? '').toUpperCase() !==
              String(refEq).toUpperCase()
          ) {
            continue;
          }
          const ord = state.orders.get(p.orderId);
          if (!ord) continue;
          if (where.order?.status && ord.status !== where.order.status) {
            continue;
          }
          if (
            where.order?.id?.notIn &&
            where.order.id.notIn.includes(ord.id)
          ) {
            continue;
          }
          return {
            ...p,
            order: {
              id: ord.id,
              invoiceNumber: ord.invoiceNumber,
              status: ord.status,
            },
          };
        }
        return null;
      },
      deleteMany: async ({ where }: any = {}) => {
        if (Array.isArray(where?.syncId?.notIn)) {
          const keep = new Set(where.syncId.notIn);
          for (const [k, v] of state.payments.entries()) {
            if (v.orderId === where.orderId && !keep.has(k)) {
              state.payments.delete(k);
            }
          }
        }
        return { count: 0 };
      },
      upsert: async ({ where, create, update }: any) => {
        const next = state.payments.has(where.syncId)
          ? { ...state.payments.get(where.syncId), ...update }
          : { id: numericId++, ...create };
        state.payments.set(where.syncId, next);
        return next;
      },
    },

    orderTable: {
      deleteMany: async ({ where }: any) => {
        state.orderTables = state.orderTables.filter(
          (lt) => lt.orderId !== where.orderId,
        );
        return { count: 1 };
      },
      createMany: async ({ data }: any) => {
        for (const item of data) {
          state.orderTables.push({
            orderId: item.orderId,
            tableId: item.tableId,
          });
        }
        return { count: data.length };
      },
    },

    customer: {
      findUnique: async () => null,
      upsert: async ({ create }: any) => create,
    },
    user: { findMany: async () => [] },
    product: { findMany: async () => [], count: async () => 50 },
    category: { findMany: async () => [] },
    kitchen: { findMany: async () => [] },
    appConfig: { findMany: async () => [] },
    cupon: { findUnique: async () => null },
    discountPromotion: { findUnique: async () => null },
    happyHourPromotion: { findUnique: async () => null },
  };

  return client;
}

async function createPosNodeApp(env: Record<string, string>): Promise<{
  app: INestApplication;
  prisma: ReturnType<typeof createFullInMemoryPosNodeStore>;
  sender: SyncSenderService;
  recovery: ContingencyRecoveryService;
  authority: WriteAuthorityService;
}> {
  const prisma = createFullInMemoryPosNodeStore();
  const moduleRef = await Test.createTestingModule({
    controllers: [
      AppController,
      SyncController,
      ContingencyController,
      SimulatedTerminalOrdersController,
    ],
    providers: [
      AppService,
      SyncConfigService,
      SyncAuthGuard,
      WriteAuthorityService,
      ContingencyReadinessService,
      ContingencyRecoveryService,
      SyncOutboxWriterService,
      SyncReceiverService,
      SyncSenderService,
      SyncStatusService,
      {
        provide: ConfigService,
        useValue: {
          get: (key: string) => env[key],
        },
      },
      {
        provide: PrismaService,
        useValue: prisma,
      },
      {
        provide: APP_GUARD,
        useClass: HeaderAuthGuard,
      },
      {
        provide: APP_GUARD,
        useClass: RolesGuard,
      },
      {
        provide: APP_GUARD,
        useClass: ReadOnlyQueryModeGuard,
      },
      {
        provide: APP_INTERCEPTOR,
        useClass: WriteAuthorityDrainInterceptor,
      },
    ],
  }).compile();

  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
    }),
  );
  await app.init();

  return {
    app,
    prisma,
    sender: moduleRef.get(SyncSenderService),
    recovery: moduleRef.get(ContingencyRecoveryService),
    authority: moduleRef.get(WriteAuthorityService),
  };
}

describe('Entrega 5 — Simulacro E2E: Contingencia, Idempotencia de Pagos, Conciliación y Corte Coordinado', () => {
  let tempDir: string;
  let localFencePath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-e2e-failover-'));
    localFencePath = path.join(tempDir, '.pos-write-authority-fence.json');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('recupera idempotentemente intentos de pago perdidos (paymentAttemptId) y bloquea referencias externas duplicadas', async () => {
    const localNode = await createPosNodeApp({
      POS_OPERATIONAL_MODE: 'local',
      SYNC_ROLE: 'primary',
      SYNC_ORIGIN_ID: 'local-primary',
      SYNC_GENERATION: '1',
      SYNC_OUTBOX_ENABLED: 'true',
      SYNC_SHARED_TOKEN: SHARED_SYNC_TOKEN,
      POS_ISOLATION_FENCE_FILE: localFencePath,
    });

    try {
      // Crear orden abierta en mesa
      const initialTs = new Date('2026-12-08T18:00:00.000Z');
      await localNode.prisma.order.upsert({
        where: { id: 'ord-pay-1' },
        create: {
          id: 'ord-pay-1',
          status: 'PENDING',
          orderType: 'LOCAL',
          total: new Prisma.Decimal(450),
          subTotal: new Prisma.Decimal(450),
          discountAmount: new Prisma.Decimal(0),
          taxAmount: new Prisma.Decimal(0),
          timestamp: initialTs,
          updatedAt: initialTs,
          invoiceNumber: null,
        },
        update: {},
      });

      const attemptId = 'PAY-11111111-2222-3333-4444-555555555555';

      // 1. Primer intento de cobro con tarjeta y referencia externa BAC-778899 (éxito en servidor, supongamos pérdida de HTTP)
      const firstFinalize = await request(localNode.app.getHttpServer())
        .patch('/orders/ord-pay-1/finalize')
        .set('x-test-role', 'cajero')
        .set('x-test-permissions', 'orders.finalize')
        .send({
          paymentAttemptId: attemptId,
          expectedUpdatedAt: initialTs.toISOString(),
          invoiceNumber: 'FAC-202612-00055',
          payments: [
            {
              method: 'tarjeta',
              amount: 450,
              currency: 'NIO',
              reference: 'BAC-778899',
            },
          ],
        })
        .expect(200);

      expect(firstFinalize.body.invoiceNumber).toBe('FAC-202612-00055');
      expect(firstFinalize.body.recoveredFromAttempt).toBe(false);

      // 2. Reintento con el MISMO paymentAttemptId y el expectedUpdatedAt original -> recupera la factura sin error 409 ni doble pago
      const retryFinalize = await request(localNode.app.getHttpServer())
        .patch('/orders/ord-pay-1/finalize')
        .set('x-test-role', 'cajero')
        .set('x-test-permissions', 'orders.finalize')
        .send({
          paymentAttemptId: attemptId,
          expectedUpdatedAt: initialTs.toISOString(),
          payments: [
            {
              method: 'tarjeta',
              amount: 450,
              currency: 'NIO',
              reference: 'BAC-778899',
            },
          ],
        })
        .expect(200);

      expect(retryFinalize.body.invoiceNumber).toBe('FAC-202612-00055');
      expect(retryFinalize.body.recoveredFromAttempt).toBe(true);
      expect(localNode.prisma._state.payments.size).toBe(1);

      // 3. Reutilizar el mismo paymentAttemptId con monto distinto -> 409 PAYMENT_ATTEMPT_CONFLICT
      const conflictAttempt = await request(localNode.app.getHttpServer())
        .patch('/orders/ord-pay-1/finalize')
        .set('x-test-role', 'cajero')
        .set('x-test-permissions', 'orders.finalize')
        .send({
          paymentAttemptId: attemptId,
          payments: [
            {
              method: 'tarjeta',
              amount: 999,
              currency: 'NIO',
              reference: 'BAC-778899',
            },
          ],
        })
        .expect(409);

      expect(conflictAttempt.body.code).toBe('PAYMENT_ATTEMPT_CONFLICT');

      // 4. Intentar cobrar OTRA orden repitiendo la misma referencia externa BAC-778899 -> 409 DUPLICATE_EXTERNAL_PAYMENT_REFERENCE
      await localNode.prisma.order.upsert({
        where: { id: 'ord-pay-2' },
        create: {
          id: 'ord-pay-2',
          status: 'PENDING',
          orderType: 'LOCAL',
          total: new Prisma.Decimal(450),
          subTotal: new Prisma.Decimal(450),
          discountAmount: new Prisma.Decimal(0),
          taxAmount: new Prisma.Decimal(0),
          timestamp: initialTs,
          updatedAt: initialTs,
          invoiceNumber: null,
        },
        update: {},
      });

      const dupRefRes = await request(localNode.app.getHttpServer())
        .patch('/orders/ord-pay-2/finalize')
        .set('x-test-role', 'cajero')
        .set('x-test-permissions', 'orders.finalize')
        .send({
          paymentAttemptId: 'PAY-99999999-8888-7777-6666-555555555555',
          expectedUpdatedAt: initialTs.toISOString(),
          payments: [
            {
              method: 'tarjeta',
              amount: 450,
              currency: 'NIO',
              reference: 'bac-778899',
            },
          ],
        })
        .expect(409);

      expect(dupRefRes.body.code).toBe('DUPLICATE_EXTERNAL_PAYMENT_REFERENCE');
      expect(dupRefRes.body.existingInvoiceNumber).toBe('FAC-202612-00055');
    } finally {
      await localNode.app.close();
    }
  });

  it('ejecuta el ciclo completo: local -> caída con cambios locales pendientes -> contingencia en Heroku -> regreso en modo recuperación -> conciliación -> corte coordinado a local (Gen #3)', async () => {
    const localNode = await createPosNodeApp({
      POS_OPERATIONAL_MODE: 'local',
      SYNC_ROLE: 'primary',
      SYNC_ORIGIN_ID: 'local-primary',
      SYNC_GENERATION: '1',
      SYNC_OUTBOX_ENABLED: 'true',
      SYNC_REMOTE_URL: 'https://pizzatogo-api.herokuapp.com',
      SYNC_SHARED_TOKEN: SHARED_SYNC_TOKEN,
      POS_ISOLATION_FENCE_FILE: localFencePath,
    });

    const herokuNode = await createPosNodeApp({
      POS_OPERATIONAL_MODE: 'read_only_query',
      SYNC_ROLE: 'receiver',
      SYNC_ORIGIN_ID: 'heroku-cloud',
      SYNC_GENERATION: '1',
      SYNC_OUTBOX_ENABLED: 'true',
      SYNC_SHARED_TOKEN: SHARED_SYNC_TOKEN,
      CONTINGENCY_ACTIVATION_ENABLED: 'true',
      POS_ISOLATION_FENCE_FILE: path.join(tempDir, '.heroku-fence.json'),
    });

    try {
      // Conectar transporte HTTP real vía supertest entre localNode y herokuNode
      localNode.sender.setTransportForTesting({
        sendBatch: async (_url, token, batch) => {
          const res = await request(herokuNode.app.getHttpServer())
            .post('/sync/batches')
            .set('Authorization', `Bearer ${token}`)
            .send(batch)
            .expect(200);
          return res.body;
        },
      });

      localNode.recovery.setExportTransportForTesting({
        fetchOutboxExport: async (params) => {
          const query = new URLSearchParams({
            afterSequence: String(params.afterSequence),
            limit: String(params.limit),
            ...(params.originId ? { originId: params.originId } : {}),
            ...(params.generation !== undefined
              ? { generation: String(params.generation) }
              : {}),
          });
          const res = await request(herokuNode.app.getHttpServer())
            .get(`/sync/export-outbox?${query.toString()}`)
            .set('Authorization', `Bearer ${params.sharedToken}`)
            .expect(200);
          return res.body as SyncOutboxExportResponseDto;
        },
      });

      // 0. Verificar /health/server-info público en ambos servidores antes del incidente
      const localInfo0 = await request(localNode.app.getHttpServer())
        .get('/health/server-info')
        .expect(200);
      expect(localInfo0.body).toMatchObject({
        operationalMode: 'local',
        writeEnabled: true,
        generation: 1,
      });

      const herokuInfo0 = await request(herokuNode.app.getHttpServer())
        .get('/health/server-info')
        .expect(200);
      expect(herokuInfo0.body).toMatchObject({
        operationalMode: 'read_only_query',
        writeEnabled: false,
      });

      // 1. Sembrar correlativos separados (local FAC-L- y contingencia CTG-H-) y mesa M-1 en ambos
      const now = new Date();
      const exp = new Date(now.getTime() + 30 * 86400 * 1000);
      for (const node of [localNode, herokuNode]) {
        await node.prisma.correlativo.upsert({
          where: { id: 'corr-local-main' },
          create: {
            id: 'corr-local-main',
            documentType: 'FACTURA',
            resolutionNumber: 'RES-LOCAL-2026',
            prefix: 'FAC-L-',
            startNumber: 1,
            endNumber: 5000,
            currentNumber: 2,
            issueDate: now,
            expirationDate: exp,
            status: 'ACTIVO',
          },
          update: {},
        });
        await node.prisma.correlativo.upsert({
          where: { id: 'corr-heroku-ctg' },
          create: {
            id: 'corr-heroku-ctg',
            documentType: 'FACTURA',
            resolutionNumber: 'RES-CTG-2026',
            prefix: 'CTG-H-',
            startNumber: 90001,
            endNumber: 95000,
            currentNumber: 90001,
            issueDate: now,
            expirationDate: exp,
            status: 'RESERVADO',
          },
          update: {},
        });
        await node.prisma.mesa.upsert({
          where: { id: 'M-1' },
          create: {
            id: 'M-1',
            numero: 1,
            nombre: 'Mesa 1',
            floor: 1,
            estado: 'DISPONIBLE',
            isActive: true,
          },
          update: {},
        });
      }

      // 2. Operación normal en Local (seq #1) y replicación exitosa hacia Heroku
      await request(localNode.app.getHttpServer())
        .post('/orders')
        .set('x-test-role', 'cajero')
        .set('x-test-permissions', 'orders.manage')
        .send({
          id: 'ord-101-synced',
          status: 'PAID',
          total: 320,
          invoiceNumber: 'FAC-L-0001',
          invoiceCorrelativoId: 'corr-local-main',
          invoiceIssuedNumber: 1,
          payments: [{ method: 'EFECTIVO', amount: 320, currency: 'NIO' }],
        })
        .expect(201);

      const initialFlush = await localNode.sender.flushPendingBatches();
      expect(initialFlush.confirmedCount).toBe(1);
      expect(herokuNode.prisma._state.orders.has('ord-101-synced')).toBe(true);

      // 3. Ocurren DOS operaciones en Local justo antes de que se corte la luz/red (seq #2 y #3 NO llegan a Heroku)
      // seq #2: borrador abierto en Mesa M-1
      await request(localNode.app.getHttpServer())
        .post('/orders')
        .set('x-test-role', 'cajero')
        .set('x-test-permissions', 'orders.manage')
        .send({
          id: 'ord-102-unsent-draft-m1',
          status: 'PENDING',
          total: 250,
          linkedTables: ['M-1'],
        })
        .expect(201);

      // seq #3: venta para llevar cobrada en efectivo con factura FAC-L-0002
      await request(localNode.app.getHttpServer())
        .post('/orders')
        .set('x-test-role', 'cajero')
        .set('x-test-permissions', 'orders.manage')
        .send({
          id: 'ord-103-unsent-paid',
          status: 'PAID',
          total: 410,
          invoiceNumber: 'FAC-L-0002',
          invoiceCorrelativoId: 'corr-local-main',
          invoiceIssuedNumber: 2,
          payments: [{ method: 'EFECTIVO', amount: 410, currency: 'NIO' }],
        })
        .expect(201);

      // Local se apaga antes de que SyncSender pueda enviar seq #2 y #3.
      // 4. Responsable activa contingencia en Heroku (Generación #2) tras confirmar apagado físico del equipo local
      const activateRes = await request(herokuNode.app.getHttpServer())
        .post('/contingency/activate-heroku')
        .set('x-test-role', 'admin')
        .set('x-test-permissions', 'settings.manage')
        .send({
          incidentReason: 'Falla eléctrica en servidor local durante servicio',
          isolationMethod: 'PHYSICAL_POWER_OFF_ATTESTED',
          attestedLocalPoweredOffOrServiceDisabled: true,
          contingencyCorrelativoId: 'corr-heroku-ctg',
          allowedOperations: {
            orders: true,
            kitchen: true,
            cash: true,
            payments: true,
            cancellations: true,
            invoicing: true,
          },
        })
        .expect(200);

      expect(activateRes.body.operationalMode).toBe('contingency');
      expect(activateRes.body.generation).toBe(2);

      // En Heroku se abre una nueva cuenta en Mesa M-1 y una venta facturada con serie de contingencia CTG-H-90001
      await request(herokuNode.app.getHttpServer())
        .post('/orders')
        .set('x-test-role', 'cajero')
        .set('x-test-permissions', 'orders.manage')
        .send({
          id: 'ord-201-cloud-m1',
          status: 'PENDING',
          total: 520,
          linkedTables: ['M-1'],
        })
        .expect(201);

      await request(herokuNode.app.getHttpServer())
        .post('/orders')
        .set('x-test-role', 'cajero')
        .set('x-test-permissions', 'orders.manage')
        .send({
          id: 'ord-202-cloud-paid',
          status: 'PAID',
          total: 680,
          invoiceNumber: 'CTG-H-90001',
          invoiceCorrelativoId: 'corr-heroku-ctg',
          invoiceIssuedNumber: 90001,
          payments: [{ method: 'EFECTIVO', amount: 680, currency: 'NIO' }],
        })
        .expect(201);

      // 5. Vuelve a encender el servidor local mientras Heroku sigue en contingencia (Gen #2):
      // El sondeo de arranque detecta que Heroku tiene la autoridad y bloquea Local en modo "recovery" con disco cercado
      const startupSnap = await localNode.authority.initializeAuthorityOnStartup({
        remoteProbeFn: async () => {
          const probe = await request(herokuNode.app.getHttpServer())
            .get('/sync/authority-probe')
            .set('Authorization', `Bearer ${SHARED_SYNC_TOKEN}`)
            .expect(200);
          return probe.body;
        },
      });
      expect(startupSnap.operationalMode).toBe('recovery');
      expect(startupSnap.writeEnabled).toBe(false);
      expect(fs.existsSync(localFencePath)).toBe(true);

      // Cualquier intento de escritura de caja contra Local es rechazado (403 SERVER_FENCED_OR_IN_RECOVERY)
      const blockedCashierWrite = await request(localNode.app.getHttpServer())
        .post('/orders')
        .set('x-test-role', 'cajero')
        .set('x-test-permissions', 'orders.manage')
        .send({ id: 'ord-illegal-local', status: 'PENDING', total: 100 })
        .expect(403);
      expect(blockedCashierWrite.body.code).toBe('SERVER_FENCED_OR_IN_RECOVERY');

      // Y el sender automático de Local NO empuja los eventos pendientes #2 y #3 sobre Heroku mientras está en recovery
      const suppressedFlush = await localNode.sender.flushPendingBatches();
      expect(suppressedFlush.batchesSent).toBe(0);

      // 6. Sincronización inversa: Local descarga los lotes de contingencia de Heroku y aísla #2 y #3 en la Bandeja de Conciliación
      const pull1 = await request(localNode.app.getHttpServer())
        .post('/contingency/pull-from-heroku')
        .set('x-test-role', 'admin')
        .set('x-test-permissions', 'settings.manage')
        .send({ maxBatches: 10 })
        .expect(200);

      expect(pull1.body.eventsApplied).toBe(2);
      expect(pull1.body.quarantinedLocalEventsCount).toBe(2);
      expect(pull1.body.pendingReconciliationCount).toBe(2);

      // Intentar reabrir Local antes de conciliar y antes de cerrar Heroku -> rechazado con 409 CUTOVER_VERIFICATION_FAILED
      const prematureReopen = await request(localNode.app.getHttpServer())
        .post('/contingency/reopen-local')
        .set('x-test-role', 'admin')
        .set('x-test-permissions', 'settings.manage')
        .send({ reason: 'Intento prematuro' })
        .expect(409);
      expect(prematureReopen.body.code).toBe('CUTOVER_VERIFICATION_FAILED');
      expect(prematureReopen.body.blockingReasons.length).toBeGreaterThanOrEqual(
        2,
      );

      // 7. Revisar y resolver la Bandeja de Conciliación
      const trayRes = await request(localNode.app.getHttpServer())
        .get('/contingency/reconciliation')
        .set('x-test-role', 'admin')
        .set('x-test-permissions', 'settings.read')
        .expect(200);

      expect(trayRes.body.pendingReviewCount).toBe(2);
      const draftRecon = trayRes.body.items.find(
        (i: any) => i.entityId === 'ord-102-unsent-draft-m1',
      );
      const paidRecon = trayRes.body.items.find(
        (i: any) => i.entityId === 'ord-103-unsent-paid',
      );
      expect(draftRecon).toBeDefined();
      expect(paidRecon).toBeDefined();

      // Protección fiscal: intentar descartar una factura cobrada (FAC-L-0002) con KEEP_CLOUD es rechazado (409)
      await request(localNode.app.getHttpServer())
        .post(`/contingency/reconciliation/${paidRecon.id}/resolve`)
        .set('x-test-role', 'admin')
        .set('x-test-permissions', 'settings.manage')
        .send({
          action: 'KEEP_CLOUD',
          notes: 'Intento inválido de descartar factura cobrada',
        })
        .expect(409);

      // Resolver borrador de Mesa M-1 con KEEP_CLOUD -> anula borrador local y libera su vínculo duplicado con M-1
      await request(localNode.app.getHttpServer())
        .post(`/contingency/reconciliation/${draftRecon.id}/resolve`)
        .set('x-test-role', 'admin')
        .set('x-test-permissions', 'settings.manage')
        .send({
          action: 'KEEP_CLOUD',
          notes: 'La mesa M-1 se reabrió y operó en Heroku durante la contingencia.',
        })
        .expect(200);

      // Resolver factura cobrada FAC-L-0002 con REQUEUE_LOCAL -> se conserva y se reenviará a Heroku al abrir Gen #3
      await request(localNode.app.getHttpServer())
        .post(`/contingency/reconciliation/${paidRecon.id}/resolve`)
        .set('x-test-role', 'admin')
        .set('x-test-permissions', 'settings.manage')
        .send({
          action: 'REQUEUE_LOCAL',
          notes: 'Recibo físico FAC-L-0002 y efectivo verificados en arqueo de caja.',
        })
        .expect(200);

      // 8. Corte coordinado (Fase 6): cerrar período de escritura en Heroku y verificar último lote
      const closeHerokuRes = await request(herokuNode.app.getHttpServer())
        .post('/contingency/return-heroku-to-query')
        .set('x-test-role', 'admin')
        .set('x-test-permissions', 'settings.manage')
        .send({
          reason: 'Corte coordinado para devolver operación al servidor local',
        })
        .expect(200);

      expect(closeHerokuRes.body.snapshot.operationalMode).toBe(
        'read_only_query',
      );
      expect(closeHerokuRes.body.snapshot.writeEnabled).toBe(false);

      // Verificar lista previa al corte en Local
      const verifyRes = await request(localNode.app.getHttpServer())
        .get('/contingency/cutover-verification')
        .set('x-test-role', 'admin')
        .set('x-test-permissions', 'settings.read')
        .expect(200);

      expect(verifyRes.body.readyToReopenLocal).toBe(true);
      expect(verifyRes.body.duplicateActiveTables).toEqual([]);
      expect(verifyRes.body.duplicateInvoiceNumbers).toEqual([]);
      expect(verifyRes.body.suggestedNextLocalGeneration).toBe(3);

      // 9. Reabrir servidor local en Generación #3 (limpia fence en disco y envía FAC-L-0002 reencolada a Heroku)
      const reopenRes = await request(localNode.app.getHttpServer())
        .post('/contingency/reopen-local')
        .set('x-test-role', 'admin')
        .set('x-test-permissions', 'settings.manage')
        .send({
          reason: 'Conciliación verificada al 100%; reapertura autorizada en Gen #3',
        })
        .expect(200);

      expect(reopenRes.body.snapshot.operationalMode).toBe('local');
      expect(reopenRes.body.snapshot.writeEnabled).toBe(true);
      expect(reopenRes.body.snapshot.generation).toBe(3);
      expect(reopenRes.body.requeuedLocalEventsCount).toBe(1);
      expect(fs.existsSync(localFencePath)).toBe(false);

      // 10. Comprobar invariantes finales en ambos servidores:
      // - Exactamente 1 cuenta activa en Mesa M-1 (ord-201-cloud-m1)
      const activeOrdersM1Local = localNode.prisma._state.orderTables.filter(
        (lt) => {
          const ord = localNode.prisma._state.orders.get(lt.orderId);
          return (
            lt.tableId === 'M-1' &&
            ord &&
            !['PAID', 'CANCELLED'].includes(ord.status)
          );
        },
      );
      expect(activeOrdersM1Local).toEqual([
        { orderId: 'ord-201-cloud-m1', tableId: 'M-1' },
      ]);

      // - Las 3 facturas (FAC-L-0001, FAC-L-0002 y CTG-H-90001) existen tanto en Local como en Heroku sin duplicados
      for (const node of [localNode, herokuNode]) {
        const invoices = [...node.prisma._state.orders.values()]
          .map((o) => o.invoiceNumber)
          .filter(Boolean)
          .sort();
        expect(invoices).toEqual(['CTG-H-90001', 'FAC-L-0001', 'FAC-L-0002']);
      }

      // - Local vuelve a aceptar operaciones nuevas en Gen #3 y Heroku rechaza escrituras de caja (403)
      await request(localNode.app.getHttpServer())
        .post('/orders')
        .set('x-test-role', 'cajero')
        .set('x-test-permissions', 'orders.manage')
        .send({ id: 'ord-301-post-cutover', status: 'PENDING', total: 190 })
        .expect(201);

      await request(herokuNode.app.getHttpServer())
        .post('/orders')
        .set('x-test-role', 'cajero')
        .set('x-test-permissions', 'orders.manage')
        .send({ id: 'ord-heroku-blocked', status: 'PENDING', total: 190 })
        .expect(403);
    } finally {
      await localNode.app.close();
      await herokuNode.app.close();
    }
  });
});
