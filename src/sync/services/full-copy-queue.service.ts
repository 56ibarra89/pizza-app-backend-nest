import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { SyncEntityType } from '../entities/sync-payload.types';
import { SyncOutboxWriterService } from './sync-outbox-writer.service';

type Transaction = Prisma.TransactionClient;
type EntityId = string | number;

interface CopyStep {
  table: string;
  entityType: SyncEntityType;
  /** Sólo identificadores: paginar podría saltar uno si algo se elimina mientras tanto. */
  loadIds: () => Promise<Array<{ id: EntityId }>>;
  record: (tx: Transaction, id: never) => Promise<void>;
}

export interface FullCopyOptions {
  /** Sin fecha se incluye todo el historial. */
  since: Date | null;
  shouldContinue: () => boolean;
  /** Claves `TIPO:id` que ya están en la cola y no hace falta repetir. */
  alreadyQueued?: ReadonlySet<string>;
}

/** Pone en la cola el estado actual completo de este servidor. */
@Injectable()
export class FullCopyQueueService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly writer: SyncOutboxWriterService,
  ) {}

  /** Devuelve `false` si dejó de ser necesario antes de terminar. */
  async queueAll(options: FullCopyOptions): Promise<boolean> {
    for (const step of this.buildSteps(options.since)) {
      for (const { id } of await step.loadIds()) {
        if (!options.shouldContinue()) return false;
        if (options.alreadyQueued?.has(`${step.entityType}:${id}`)) continue;
        await this.recordLocked(step, id);
      }
    }
    return true;
  }

  /**
   * El bloqueo de lectura evita copiar una versión anterior a la que otra venta está guardando:
   * ese cambio espera y se encola después.
   */
  private async recordLocked(step: CopyStep, id: EntityId): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM ${Prisma.raw(`"${step.table}"`)} WHERE "id" = ${id} FOR SHARE`;
      await step.record(tx, id as never);
    });
  }

  /** El orden respeta las dependencias: lo que otra entidad necesita se envía antes. */
  private buildSteps(since: Date | null): CopyStep[] {
    const { prisma, writer } = this;
    const select = { id: true } as const;
    const recentOrders: Prisma.OrderWhereInput = since
      ? {
          OR: [
            { timestamp: { gte: since } },
            { paidAt: { gte: since } },
            { status: { notIn: ['PAID', 'CANCELLED'] } },
          ],
        }
      : {};
    const orderStep = (parents: boolean): CopyStep => ({
      table: 'Order',
      entityType: 'ORDER',
      loadIds: () =>
        prisma.order.findMany({
          where: {
            ...recentOrders,
            parentOrderId: parents ? null : { not: null },
          },
          orderBy: [{ timestamp: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
          select,
        }),
      record: (tx, id) => writer.recordOrderById(tx, id),
    });

    return [
      {
        table: 'Kitchen',
        entityType: 'KITCHEN',
        loadIds: () =>
          prisma.kitchen.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordKitchenById(tx, id),
      },
      {
        table: 'AccessRole',
        entityType: 'ACCESS_ROLE',
        loadIds: () =>
          prisma.accessRole.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordAccessRoleById(tx, id),
      },
      {
        table: 'User',
        entityType: 'USER',
        loadIds: () => prisma.user.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordUserById(tx, id),
      },
      {
        table: 'Category',
        entityType: 'CATEGORY',
        loadIds: () =>
          prisma.category.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordCategoryById(tx, id),
      },
      {
        table: 'Product',
        entityType: 'PRODUCT',
        // Un combo necesita que sus productos existan antes.
        loadIds: () =>
          prisma.product.findMany({
            orderBy: [{ isCombo: 'asc' }, { id: 'asc' }],
            select,
          }),
        record: (tx, id) => writer.recordProductById(tx, id),
      },
      {
        table: 'Mesa',
        entityType: 'MESA',
        loadIds: () => prisma.mesa.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordMesaById(tx, id),
      },
      {
        table: 'AppConfig',
        entityType: 'APP_CONFIG',
        loadIds: () =>
          prisma.appConfig.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordAppConfigById(tx, id),
      },
      {
        table: 'DiscountPromotion',
        entityType: 'PROMOTION',
        loadIds: () =>
          prisma.discountPromotion.findMany({
            orderBy: { id: 'asc' },
            select,
          }),
        record: (tx, id) => writer.recordDiscountPromotionById(tx, id),
      },
      {
        table: 'HappyHourPromotion',
        entityType: 'PROMOTION',
        loadIds: () =>
          prisma.happyHourPromotion.findMany({
            orderBy: { id: 'asc' },
            select,
          }),
        record: (tx, id) => writer.recordHappyHourPromotionById(tx, id),
      },
      {
        table: 'Cupon',
        entityType: 'PROMOTION',
        loadIds: () =>
          prisma.cupon.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordCouponById(tx, id),
      },
      {
        table: 'Certificado',
        entityType: 'PROMOTION',
        loadIds: () =>
          prisma.certificado.findMany({
            orderBy: { id: 'asc' },
            select,
          }),
        record: (tx, id) => writer.recordCertificateById(tx, id),
      },
      {
        table: 'Correlativo',
        entityType: 'CORRELATIVO',
        loadIds: () =>
          prisma.correlativo.findMany({
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select,
          }),
        record: (tx, id) => writer.recordCorrelativoById(tx, id),
      },
      {
        table: 'Customer',
        entityType: 'CUSTOMER',
        loadIds: () =>
          prisma.customer.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordCustomerById(tx, id),
      },
      {
        table: 'Shift',
        entityType: 'SHIFT',
        loadIds: () =>
          prisma.shift.findMany({
            where: since
              ? { OR: [{ startTime: { gte: since } }, { status: 'OPEN' }] }
              : {},
            orderBy: [{ startTime: 'asc' }, { id: 'asc' }],
            select,
          }),
        record: (tx, id) => writer.recordShiftById(tx, id),
      },
      {
        table: 'CashExpense',
        entityType: 'CASH_EXPENSE',
        loadIds: () =>
          prisma.cashExpense.findMany({
            where: since ? { createdAt: { gte: since } } : {},
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select,
          }),
        record: (tx, id) => writer.recordCashExpenseById(tx, id),
      },
      orderStep(true),
      orderStep(false),
    ];
  }
}
