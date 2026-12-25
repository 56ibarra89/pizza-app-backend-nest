import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma, SyncOutboxStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { CloudFullSendStatusDto } from '../dto/cloud-connection.dto';
import { CloudConnectionStore } from './cloud-connection.store';
import { FullCopyQueueService } from './full-copy-queue.service';
import { SyncConfigService } from './sync-config.service';
import { WriteAuthorityService } from './write-authority.service';

/** Encola el estado actual completo del servidor local para una nube que aún no lo tiene. */
@Injectable()
export class CloudFullSendService {
  private readonly logger = new Logger(CloudFullSendService.name);
  private isPreparing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: CloudConnectionStore,
    private readonly syncConfig: SyncConfigService,
    private readonly copyQueue: FullCopyQueueService,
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
      const since = new Date();
      since.setUTCMonth(
        since.getUTCMonth() - this.syncConfig.getReplicaRetentionMonths(),
      );
      const finished = await this.copyQueue.queueAll({
        since,
        shouldContinue: () =>
          this.isPending() &&
          this.store.get()?.fullSend?.startedAt === startedAt,
      });
      if (!finished) return;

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
}
