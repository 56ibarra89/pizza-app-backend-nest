import {
  ConflictException,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type {
  AssumeCloudPrimaryDto,
  CloudCopyStatusDto,
  CloudReleaseDto,
  ReleaseCloudPrimaryDto,
} from '../dto/cloud-connection.dto';
import { NON_REPLICATED_APP_CONFIG_IDS } from '../entities/sync-payload.types';
import {
  assertNoOpenWork,
  countEssentialData,
  findMissingData,
} from '../validators/server-handover.validator';
import { FullCopyQueueService } from './full-copy-queue.service';
import { SyncConfigService } from './sync-config.service';
import { SyncStatusService } from './sync-status.service';
import { WriteAuthorityService } from './write-authority.service';

/** En la base y no en un archivo: el disco de la nube se borra en cada reinicio. */
const COPY_STATE_ID = 'cloud_copy_state';
const COUNT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

interface CloudCopyState {
  copyId: string;
  fromSequence: number;
  /** Vacío mientras se preparan los datos: si la nube se reinicia, se retoma. */
  queuedAt: string | null;
}

/** Corre en la nube: toma la venta en «Solo nube» y la entrega de nuevo a un servidor local. */
@Injectable()
export class CloudPrimaryService implements OnApplicationBootstrap {
  private readonly logger = new Logger(CloudPrimaryService.name);
  private copy: CloudCopyState | null = null;
  private isPreparing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly syncConfig: SyncConfigService,
    private readonly writeAuthority: WriteAuthorityService,
    private readonly status: SyncStatusService,
    private readonly copyQueue: FullCopyQueueService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.syncConfig.getRole() !== 'receiver') return;
    const row = await this.prisma.appConfig.findUnique({
      where: { id: COPY_STATE_ID },
    });
    this.setCopy((row?.data as unknown as CloudCopyState | null) ?? null);
  }

  /** Una nube que nunca recibió datos de un local puede empezar a vender por su cuenta. */
  async canStartStandalone(): Promise<boolean> {
    return (
      this.syncConfig.getRole() === 'receiver' &&
      this.writeAuthority.getOperationalMode() === 'read_only_query' &&
      (await this.prisma.syncOriginCheckpoint.count()) === 0
    );
  }

  async startStandalone(actorUsername: string): Promise<void> {
    if (!(await this.canStartStandalone())) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CLOUD_IS_A_COPY',
        message:
          'Esta nube es la copia de un servidor local. Elige «Solo nube» desde ese servidor para comprobar que tiene todo.',
      });
    }
    await this.writeAuthority.assumeCloudPrimary({
      generation: this.writeAuthority.getEffectiveGeneration() + 1,
      priorOriginId: null,
      priorGeneration: null,
      priorContiguousSequence: null,
      actorUsername,
      reason: 'El negocio empieza a trabajar solo con la nube.',
    });
  }

  /** El local ya está bloqueado. Sólo se acepta si la nube tiene exactamente todo lo suyo. */
  async assume(dto: AssumeCloudPrimaryDto): Promise<void> {
    if (this.writeAuthority.getOperationalMode() === 'read_only_query') {
      const checkpoint = (await this.status.getCheckpoints()).find(
        (item) =>
          item.originId === dto.originId &&
          item.generation === dto.originGeneration,
      );
      const missing = findMissingData(
        dto.counts,
        await countEssentialData(this.prisma, new Date(dto.countedSince)),
      );
      if (
        !checkpoint ||
        checkpoint.contiguousSequence < dto.finalSequence ||
        checkpoint.pendingGaps.length > 0 ||
        missing.length > 0
      ) {
        throw new ConflictException({
          statusCode: 409,
          code: 'CLOUD_COPY_INCOMPLETE',
          missing,
          message:
            'La nube todavía no tiene todos los datos. Usa «Enviar todo», espera a que termine e intenta de nuevo.',
        });
      }
      // Lo que quedara de un período anterior no pertenece a esta operación.
      await this.clearCopy();
    }
    await this.writeAuthority.assumeCloudPrimary({
      generation: dto.generation,
      priorOriginId: dto.originId,
      priorGeneration: dto.originGeneration,
      priorContiguousSequence: dto.finalSequence,
      actorUsername: dto.requestedBy,
      reason: 'El negocio pasa a trabajar solo con la nube.',
    });
  }

  /** Prepara todos los datos para un servidor local. La nube sigue vendiendo mientras tanto. */
  async prepareCopy(copyId: string): Promise<CloudCopyStatusDto> {
    if (this.copy?.copyId !== copyId) {
      if (!this.writeAuthority.isCloudPrimary()) {
        throw new ConflictException({
          statusCode: 409,
          code: 'CLOUD_NOT_SELLING',
          message: 'Esa nube no está vendiendo: no hay datos que traer.',
        });
      }
      const latest = await this.findLastEvent();
      await this.saveCopy({
        copyId,
        fromSequence: latest ? Number(latest.sequenceNumber) : 0,
        queuedAt: null,
      });
      // La copia nueva reemplaza a la anterior; las eliminaciones se conservan.
      await this.prisma.syncOutboxEvent.deleteMany({
        where: {
          originId: this.syncConfig.getOriginId(),
          operation: { not: 'DELETE' },
          sequenceNumber: { lte: BigInt(this.copy?.fromSequence ?? 0) },
        },
      });
    }
    void this.prepareIfNeeded();
    return {
      originId: this.syncConfig.getOriginId(),
      generation: this.writeAuthority.isCloudPrimary()
        ? this.writeAuthority.getEffectiveGeneration()
        : ((await this.findLastEvent())?.generation ??
          this.writeAuthority.getEffectiveGeneration()),
      prepared: Boolean(this.copy?.queuedAt),
    };
  }

  @Cron(CronExpression.EVERY_30_SECONDS)
  async prepareIfNeeded(): Promise<void> {
    const copy = this.copy;
    if (
      this.isPreparing ||
      !copy ||
      copy.queuedAt ||
      !this.writeAuthority.isCloudPrimary()
    ) {
      return;
    }
    this.isPreparing = true;
    try {
      const finished = await this.copyQueue.queueAll({
        since: null,
        shouldContinue: () =>
          this.copy?.copyId === copy.copyId &&
          this.writeAuthority.isCloudPrimary(),
      });
      if (finished && this.copy?.copyId === copy.copyId) {
        await this.saveCopy({ ...copy, queuedAt: new Date().toISOString() });
      }
    } catch {
      // El detalle de Prisma puede incluir datos de clientes o usuarios.
      this.logger.warn(
        'No se pudo preparar la copia para el servidor local. Se intentará de nuevo.',
      );
    } finally {
      this.isPreparing = false;
    }
  }

  /** La nube deja de vender y entrega el final exacto de sus cambios. Se puede repetir. */
  async release(dto: ReleaseCloudPrimaryDto): Promise<CloudReleaseDto | null> {
    const release = () =>
      this.writeAuthority.releaseCloudPrimary({
        generation: dto.generation,
        actorUsername: dto.requestedBy,
        reason: 'La venta vuelve al servidor local.',
      });

    if (!this.writeAuthority.isCloudPrimary()) {
      if (dto.copyId) this.assertCopyReady(dto.copyId);
      await release();
    } else {
      await this.writeAuthority.runWithWritesClosed(async () => {
        if (dto.copyId) {
          this.assertCopyReady(dto.copyId);
          await assertNoOpenWork(this.prisma, 'en la nube');
          await this.queueMissing();
        } else {
          await this.assertUnused();
        }
        await release();
      });
    }
    return dto.copyId ? this.describeRelease() : null;
  }

  /** El local ya vende: la cola de la copia no vuelve a usarse. */
  async completeCopy(copyId: string): Promise<void> {
    if (this.writeAuthority.isCloudPrimary() || this.copy?.copyId !== copyId) {
      return;
    }
    await this.clearCopy();
  }

  private assertCopyReady(copyId: string): void {
    if (this.copy?.copyId === copyId && this.copy.queuedAt) return;
    throw new ConflictException({
      statusCode: 409,
      code: 'COPY_NOT_READY',
      message: 'La copia hacia el servidor local todavía no está completa.',
    });
  }

  /** Con las ventas cerradas, incluye lo que se estuviera guardando cuando empezó la copia. */
  private async queueMissing(): Promise<void> {
    const queued = await this.prisma.syncOutboxEvent.findMany({
      where: this.ownEvents(),
      select: { entityType: true, entityId: true },
      distinct: ['entityType', 'entityId'],
    });
    await this.copyQueue.queueAll({
      since: null,
      shouldContinue: () => true,
      alreadyQueued: new Set(
        queued.map((event) => `${event.entityType}:${event.entityId}`),
      ),
    });
  }

  /** Nadie vendió ni cambió nada aquí desde que la nube tomó la venta. */
  private async assertUnused(): Promise<void> {
    const since = new Date(
      this.writeAuthority.getSnapshot().authorizedAt ?? Date.now(),
    );
    const changed = { where: { updatedAt: { gte: since } } };
    const counts = await Promise.all([
      this.prisma.order.count(changed),
      this.prisma.shift.count(changed),
      this.prisma.product.count(changed),
      this.prisma.customer.count(changed),
      this.prisma.appConfig.count({
        where: {
          ...changed.where,
          id: { notIn: [...NON_REPLICATED_APP_CONFIG_IDS] },
        },
      }),
      this.prisma.syncOutboxEvent.count({ where: this.ownEvents() }),
    ]);
    if (counts.some((count) => count > 0)) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CLOUD_ALREADY_SELLING',
        message:
          'La nube ya registró cambios. Para volver a vender en local primero hay que traerlos.',
      });
    }
  }

  private async describeRelease(): Promise<CloudReleaseDto> {
    const latest = await this.findLastEvent();
    const fromSequence = this.copy?.fromSequence ?? 0;
    const originId = this.syncConfig.getOriginId();
    const generation =
      latest?.generation ?? this.writeAuthority.getEffectiveGeneration();
    const since = new Date(Date.now() - COUNT_WINDOW_MS);
    const [eventCount, counts] = await Promise.all([
      this.prisma.syncOutboxEvent.count({
        where: {
          originId,
          generation,
          sequenceNumber: { gt: BigInt(fromSequence) },
        },
      }),
      countEssentialData(this.prisma, since),
    ]);
    return {
      originId,
      generation,
      finalSequence: Number(latest?.sequenceNumber ?? 0),
      fromSequence,
      eventCount,
      countedSince: since.toISOString(),
      counts,
    };
  }

  private ownEvents(): Prisma.SyncOutboxEventWhereInput {
    return {
      originId: this.syncConfig.getOriginId(),
      generation: this.writeAuthority.getEffectiveGeneration(),
    };
  }

  private findLastEvent() {
    return this.prisma.syncOutboxEvent.findFirst({
      where: { originId: this.syncConfig.getOriginId() },
      orderBy: { sequenceNumber: 'desc' },
      select: { sequenceNumber: true, generation: true },
    });
  }

  private setCopy(copy: CloudCopyState | null): void {
    this.copy = copy;
    this.writeAuthority.setCopyToLocalActive(copy !== null);
  }

  private async saveCopy(copy: CloudCopyState): Promise<void> {
    const data = copy as unknown as Prisma.InputJsonValue;
    await this.prisma.appConfig.upsert({
      where: { id: COPY_STATE_ID },
      create: { id: COPY_STATE_ID, data },
      update: { data },
    });
    this.setCopy(copy);
  }

  private async clearCopy(): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.appConfig.deleteMany({ where: { id: COPY_STATE_ID } }),
      this.prisma.syncOutboxEvent.deleteMany({
        where: { originId: this.syncConfig.getOriginId() },
      }),
    ]);
    this.setCopy(null);
  }
}
