import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma, SyncOutboxStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { CloudFullSendStatusDto } from '../dto/cloud-connection.dto';
import { CloudConnectionStore } from './cloud-connection.store';
import { SyncConfigService } from './sync-config.service';
import { SyncOutboxWriterService } from './sync-outbox-writer.service';
import { WriteAuthorityService } from './write-authority.service';

type Transaction = Prisma.TransactionClient;
type EntityId = string | number;

interface FullSendStep {
  table: string;
  /** Sólo identificadores: paginar podría saltar uno si algo se elimina mientras tanto. */
  loadIds: () => Promise<Array<{ id: EntityId }>>;
  record: (tx: Transaction, id: never) => Promise<void>;
}

/** Encola el estado actual completo del servidor local para una nube que aún no lo tiene. */
@Injectable()
export class CloudFullSendService {
  private readonly logger = new Logger(CloudFullSendService.name);
  private isPreparing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: CloudConnectionStore,
    private readonly syncConfig: SyncConfigService,
    private readonly writer: SyncOutboxWriterService,
    private readonly writeAuthority: WriteAuthorityService,
  ) {}

  async getStatus(): Promise<CloudFullSendStatusDto | null> {
    const connection = this.store.get();
    const fullSend = connection?.fullSend;
    if (!fullSend || connection?.mode !== 'LOCAL_AND_CLOUD') return null;

    const range = {
      sequenceNumber: {
        gt: BigInt(fullSend.fromSequence),
        ...(fullSend.throughSequence === null
          ? {}
          : { lte: BigInt(fullSend.throughSequence) }),
      },
    };
    const [pendingCount, failedCount] = await Promise.all([
      this.prisma.syncOutboxEvent.count({
        where: { ...range, status: SyncOutboxStatus.PENDING },
      }),
      this.prisma.syncOutboxEvent.count({
        where: { ...range, status: SyncOutboxStatus.FAILED },
      }),
    ]);
    const phase = !fullSend.queuedAt
      ? 'PREPARING'
      : pendingCount > 0
        ? 'SENDING'
        : failedCount > 0
          ? 'NEEDS_ATTENTION'
          : 'DONE';
    return {
      phase,
      startedAt: fullSend.startedAt,
      pendingCount,
      failedCount,
    };
  }

  /** Vuelve a enviar todo a la nube actual. */
  async restart(actorUsername: string): Promise<void> {
    if (!this.syncConfig.isSenderEnabled()) {
      throw new ConflictException('Configura primero una nube.');
    }
    const status = await this.getStatus();
    if (status?.phase === 'PREPARING' || status?.phase === 'SENDING') {
      throw new ConflictException('El envío completo ya está en curso.');
    }
    this.store.save({
      // La primera vez, la conexión puede venir todavía de las variables del servidor.
      ...(this.store.get() ?? {
        mode: 'LOCAL_AND_CLOUD',
        url: this.syncConfig.getRemoteBaseUrl(),
        token: this.syncConfig.getSharedToken(),
        afterSequence: 0,
        baseSequence: 0,
      }),
      updatedAt: new Date().toISOString(),
      updatedBy: actorUsername,
      fullSend: {
        startedAt: new Date().toISOString(),
        queuedAt: null,
        fromSequence: await this.getLastSequence(),
        throughSequence: null,
      },
    });
    void this.prepareIfNeeded();
  }

  async getLastSequence(): Promise<number> {
    const latest = await this.prisma.syncOutboxEvent.findFirst({
      orderBy: { sequenceNumber: 'desc' },
      select: { sequenceNumber: true },
    });
    return latest ? Number(latest.sequenceNumber) : 0;
  }

  /** También retoma la preparación si el servidor se reinició o perdió la autoridad a la mitad. */
  @Cron(CronExpression.EVERY_30_SECONDS)
  async prepareIfNeeded(): Promise<void> {
    if (this.isPreparing || !this.isPending()) return;
    this.isPreparing = true;
    try {
      const startedAt = this.store.get()?.fullSend?.startedAt;
      for (const step of this.buildSteps()) {
        for (const { id } of await step.loadIds()) {
          if (
            !this.isPending() ||
            this.store.get()?.fullSend?.startedAt !== startedAt
          ) {
            return;
          }
          await this.recordLocked(step, id);
        }
      }

      const throughSequence = await this.getLastSequence();
      const connection = this.store.get();
      if (connection?.fullSend?.startedAt !== startedAt || !connection) return;
      this.store.save({
        ...connection,
        fullSend: {
          ...connection.fullSend!,
          queuedAt: new Date().toISOString(),
          throughSequence,
        },
      });
      this.logger.log('Envío completo a la nube preparado.');
    } catch (err) {
      const code =
        err instanceof Prisma.PrismaClientKnownRequestError
          ? err.code
          : 'sin código';
      // El detalle de Prisma puede incluir datos de clientes o usuarios.
      this.logger.warn(
        `No se pudo preparar el envío completo a la nube (${code}). Se intentará de nuevo.`,
      );
    } finally {
      this.isPreparing = false;
    }
  }

  private isPending(): boolean {
    const connection = this.store.get();
    return Boolean(
      connection?.mode === 'LOCAL_AND_CLOUD' &&
      connection.fullSend &&
      !connection.fullSend.queuedAt &&
      this.syncConfig.isSenderEnabled() &&
      this.writeAuthority.isOutboxCaptureActiveForCurrentMode(),
    );
  }

  /**
   * El bloqueo de lectura evita copiar una versión anterior a la que otra venta está guardando:
   * ese cambio espera y se encola después.
   */
  private async recordLocked(step: FullSendStep, id: EntityId): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM ${Prisma.raw(`"${step.table}"`)} WHERE "id" = ${id} FOR SHARE`;
      await step.record(tx, id as never);
    });
  }

  /** El orden respeta las dependencias: lo que otra entidad necesita se envía antes. */
  private buildSteps(): FullSendStep[] {
    const { prisma, writer } = this;
    const since = new Date();
    since.setUTCMonth(
      since.getUTCMonth() - this.syncConfig.getReplicaRetentionMonths(),
    );
    const select = { id: true } as const;
    const recentOrders: Prisma.OrderWhereInput = {
      OR: [
        { timestamp: { gte: since } },
        { paidAt: { gte: since } },
        { status: { notIn: ['PAID', 'CANCELLED'] } },
      ],
    };
    const orderStep = (parents: boolean): FullSendStep => ({
      table: 'Order',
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
        loadIds: () =>
          prisma.kitchen.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordKitchenById(tx, id),
      },
      {
        table: 'AccessRole',
        loadIds: () =>
          prisma.accessRole.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordAccessRoleById(tx, id),
      },
      {
        table: 'User',
        loadIds: () => prisma.user.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordUserById(tx, id),
      },
      {
        table: 'Category',
        loadIds: () =>
          prisma.category.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordCategoryById(tx, id),
      },
      {
        table: 'Product',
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
        loadIds: () => prisma.mesa.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordMesaById(tx, id),
      },
      {
        table: 'AppConfig',
        loadIds: () =>
          prisma.appConfig.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordAppConfigById(tx, id),
      },
      {
        table: 'DiscountPromotion',
        loadIds: () =>
          prisma.discountPromotion.findMany({
            orderBy: { id: 'asc' },
            select,
          }),
        record: (tx, id) => writer.recordDiscountPromotionById(tx, id),
      },
      {
        table: 'HappyHourPromotion',
        loadIds: () =>
          prisma.happyHourPromotion.findMany({
            orderBy: { id: 'asc' },
            select,
          }),
        record: (tx, id) => writer.recordHappyHourPromotionById(tx, id),
      },
      {
        table: 'Cupon',
        loadIds: () =>
          prisma.cupon.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordCouponById(tx, id),
      },
      {
        table: 'Certificado',
        loadIds: () =>
          prisma.certificado.findMany({
            orderBy: { id: 'asc' },
            select,
          }),
        record: (tx, id) => writer.recordCertificateById(tx, id),
      },
      {
        table: 'Correlativo',
        loadIds: () =>
          prisma.correlativo.findMany({
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select,
          }),
        record: (tx, id) => writer.recordCorrelativoById(tx, id),
      },
      {
        table: 'Customer',
        loadIds: () =>
          prisma.customer.findMany({ orderBy: { id: 'asc' }, select }),
        record: (tx, id) => writer.recordCustomerById(tx, id),
      },
      {
        table: 'Shift',
        loadIds: () =>
          prisma.shift.findMany({
            where: { OR: [{ startTime: { gte: since } }, { status: 'OPEN' }] },
            orderBy: [{ startTime: 'asc' }, { id: 'asc' }],
            select,
          }),
        record: (tx, id) => writer.recordShiftById(tx, id),
      },
      {
        table: 'CashExpense',
        loadIds: () =>
          prisma.cashExpense.findMany({
            where: { createdAt: { gte: since } },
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
