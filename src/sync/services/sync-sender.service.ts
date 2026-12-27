import {
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { SyncOutboxStatus } from '@prisma/client';
import { PinHasherService } from '../../common/security/pin-hasher.service';
import { PrismaService } from '../../prisma/prisma.service';
import type {
  ReceiveSyncBatchDto,
  ReceiveSyncBatchResponseDto,
  SyncEventEnvelopeDto,
} from '../dto/sync-batch.dto';
import {
  SYNC_CONTRACT_VERSION,
  type SyncEntityType,
  type SyncOperationType,
  type UserCredentialsSyncV1,
} from '../entities/sync-payload.types';
import { SyncConfigService } from './sync-config.service';
import { WriteAuthorityService } from './write-authority.service';

export interface SyncBatchTransport {
  sendBatch(
    remoteBaseUrl: string,
    sharedToken: string,
    batch: ReceiveSyncBatchDto,
  ): Promise<ReceiveSyncBatchResponseDto>;
}

const defaultHttpTransport: SyncBatchTransport = {
  async sendBatch(remoteBaseUrl, sharedToken, batch) {
    const response = await fetch(`${remoteBaseUrl}/sync/batches`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(45_000),
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sharedToken}`,
        'X-Sync-Origin': batch.originId,
      },
      body: JSON.stringify(batch),
    });

    const body = (await response.json().catch(() => null)) as
      | (ReceiveSyncBatchResponseDto & { message?: unknown })
      | null;
    if (!response.ok || !body) {
      const detail = Array.isArray(body?.message)
        ? body.message.join(', ')
        : typeof body?.message === 'string'
          ? body.message
          : `HTTP ${response.status}`;
      const error = new Error(`Error enviando lote sync: ${detail}`) as Error & {
        statusCode?: number;
      };
      error.statusCode = response.status;
      throw error;
    }
    return body;
  },
};

export function computeExponentialBackoffMs(
  attempts: number,
  baseMs: number,
  maxMs: number,
): number {
  const exponent = Math.max(0, Math.min(attempts - 1, 10));
  return Math.min(maxMs, baseMs * Math.pow(2, exponent));
}

@Injectable()
export class SyncSenderService {
  private readonly logger = new Logger(SyncSenderService.name);
  private isFlushing = false;
  private transport: SyncBatchTransport = defaultHttpTransport;

  private lastConfirmedAt: Date | null = null;
  private lastAttemptAt: Date | null = null;
  private consecutiveFailures = 0;
  private lastError: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly syncConfig: SyncConfigService,
    @Optional() private readonly writeAuthority?: WriteAuthorityService,
    @Optional() private readonly pinHasher?: PinHasherService,
  ) {}

  setTransportForTesting(customTransport: SyncBatchTransport): void {
    this.transport = customTransport;
  }

  getRuntimeStats() {
    return {
      lastConfirmedAt: this.lastConfirmedAt,
      lastAttemptAt: this.lastAttemptAt,
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
      isFlushing: this.isFlushing,
    };
  }

  /** Detiene el envío mientras cambia la nube de destino, para no mezclar lotes entre ambas. */
  async runWithSendingPaused<T>(
    action: () => Promise<T>,
    timeoutMs = 50_000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (this.isFlushing) {
      if (Date.now() >= deadline) {
        throw new ServiceUnavailableException(
          'Hay un envío en curso hacia la nube. Intenta de nuevo en un minuto.',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    this.isFlushing = true;
    try {
      const result = await action();
      this.consecutiveFailures = 0;
      this.lastError = null;
      return result;
    } finally {
      this.isFlushing = false;
    }
  }

  @Cron('*/15 * * * * *')
  async handleScheduledFlush(): Promise<void> {
    if (!this.syncConfig.isSenderEnabled() || this.isFlushing) return;
    if (this.writeAuthority) {
      const mode = this.writeAuthority.getOperationalMode();
      if (
        mode === 'uncertain_blocked' ||
        mode === 'recovery' ||
        mode === 'fenced_isolated' ||
        mode === 'read_only_query'
      ) {
        return;
      }
    }
    await this.flushPendingBatches().catch((err) => {
      this.logger.warn(`Fallo en ciclo programado de sincronización: ${err}`);
    });
  }

  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async handleScheduledRetentionCleanup(): Promise<void> {
    if (!this.syncConfig.isOutboxCaptureEnabled()) return;
    await this.pruneConfirmedEvents().catch((err) => {
      this.logger.warn(
        `No se pudo depurar el historial confirmado de SyncOutboxEvent: ${err}`,
      );
    });
  }

  /**
   * Envía lotes pendientes hasta vaciar los elegibles o encontrar un error transitorio.
   * Si no existen filas PENDING listas, no realiza ninguna petición HTTP (conserva horas Eco).
   */
  async flushPendingBatches(maxBatches = 10): Promise<{
    batchesSent: number;
    confirmedCount: number;
    rejectedCount: number;
  }> {
    if (!this.syncConfig.isSenderEnabled()) {
      return { batchesSent: 0, confirmedCount: 0, rejectedCount: 0 };
    }
    if (this.writeAuthority) {
      const mode = this.writeAuthority.getOperationalMode();
      if (
        mode === 'uncertain_blocked' ||
        mode === 'recovery' ||
        mode === 'fenced_isolated' ||
        mode === 'read_only_query'
      ) {
        return { batchesSent: 0, confirmedCount: 0, rejectedCount: 0 };
      }
    }
    if (this.isFlushing) {
      return { batchesSent: 0, confirmedCount: 0, rejectedCount: 0 };
    }

    const remoteBaseUrl = this.syncConfig.getSenderBaseUrl();
    const sharedToken = this.syncConfig.getSenderToken();
    if (!remoteBaseUrl || !sharedToken) {
      return { batchesSent: 0, confirmedCount: 0, rejectedCount: 0 };
    }

    this.isFlushing = true;
    let batchesSent = 0;
    let confirmedCount = 0;
    let rejectedCount = 0;

    try {
      const batchSize = this.syncConfig.getBatchSize();
      const catalogOnly = this.syncConfig.isCatalogOnly();

      while (batchesSent < maxBatches) {
        const now = new Date();
        // Margen de 150 ms sobre createdAt para evitar encadenar sobre una transacción anterior aún en commit
        const settledCutoff = new Date(now.getTime() - 150);
        const rows = await this.prisma.syncOutboxEvent.findMany({
          where: {
            ...this.syncConfig.getOutboxScope(),
            status: SyncOutboxStatus.PENDING,
            ...(!catalogOnly && { nextRetryAt: { lte: now } }),
            createdAt: { lte: settledCutoff },
          },
          orderBy: { sequenceNumber: 'asc' },
          take: batchSize,
        });
        // Un producto no puede adelantar a su categoría si está en reintento.
        const waiting = catalogOnly
          ? rows.findIndex((row) => row.nextRetryAt > now)
          : -1;
        const pendingRows = waiting < 0 ? rows : rows.slice(0, waiting);

        if (pendingRows.length === 0) {
          break;
        }

        // Agrupar por (originId, generation) manteniendo orden estricto
        const targetOrigin = pendingRows[0].originId;
        const targetGen = pendingRows[0].generation;
        const groupRows = pendingRows.filter(
          (row) =>
            row.originId === targetOrigin && row.generation === targetGen,
        );

        const envelopes = await this.buildEnvelopesWithPredecessors(
          targetOrigin,
          targetGen,
          groupRows,
        );

        const attemptTime = new Date();
        this.lastAttemptAt = attemptTime;

        const batchDto: ReceiveSyncBatchDto = {
          contractVersion: SYNC_CONTRACT_VERSION,
          originId: targetOrigin,
          generation: targetGen,
          sentAt: attemptTime.toISOString(),
          events: envelopes,
        };

        try {
          const response = await this.transport.sendBatch(
            remoteBaseUrl,
            sharedToken,
            batchDto,
          );

          const allAckIds = [
            ...new Set([
              ...(response.confirmedEventIds ?? []),
              ...(response.alreadyConfirmedIds ?? []),
            ]),
          ];
          const confirmedAt = new Date();

          if (allAckIds.length > 0) {
            await this.prisma.syncOutboxEvent.updateMany({
              where: { id: { in: allAckIds } },
              data: {
                status: SyncOutboxStatus.CONFIRMED,
                confirmedAt,
                lastAttemptAt: attemptTime,
                lastError: null,
              },
            });
            confirmedCount += allAckIds.length;
            this.lastConfirmedAt = confirmedAt;
          }

          if (response.rejectedEvents?.length) {
            for (const rejected of response.rejectedEvents) {
              await this.prisma.syncOutboxEvent.update({
                where: { id: rejected.eventId },
                data: {
                  status: SyncOutboxStatus.FAILED,
                  attempts: { increment: 1 },
                  lastAttemptAt: attemptTime,
                  lastError: rejected.error,
                },
              });
              rejectedCount += 1;
            }
            this.lastError = `Evento rechazado (${response.rejectedEvents[0].eventId}): ${response.rejectedEvents[0].error}`;
          } else {
            this.consecutiveFailures = 0;
            this.lastError = null;
          }

          batchesSent += 1;
          if (groupRows.length < batchSize) {
            break;
          }
        } catch (err: unknown) {
          const errorMessage =
            err instanceof Error ? err.message : String(err);
          this.consecutiveFailures += 1;
          this.lastError = errorMessage;

          const baseMs = this.syncConfig.getBaseBackoffMs();
          const maxMs = this.syncConfig.getMaxBackoffMs();

          await Promise.all(
            groupRows.map((row) => {
              const nextAttempts = row.attempts + 1;
              const backoffMs = computeExponentialBackoffMs(
                nextAttempts,
                baseMs,
                maxMs,
              );
              return this.prisma.syncOutboxEvent.update({
                where: { id: row.id },
                data: {
                  attempts: nextAttempts,
                  lastAttemptAt: attemptTime,
                  nextRetryAt: new Date(attemptTime.getTime() + backoffMs),
                  lastError: errorMessage,
                },
              });
            }),
          );
          break;
        }
      }

      return { batchesSent, confirmedCount, rejectedCount };
    } finally {
      this.isFlushing = false;
    }
  }

  private async buildEnvelopesWithPredecessors(
    originId: string,
    generation: number,
    rows: Array<{
      id: string;
      sequenceNumber: bigint;
      schemaVersion: number;
      entityType: string;
      entityId: string;
      operation: string;
      entityVersionAt: Date;
      businessDate: string;
      payload: unknown;
    }>,
  ): Promise<SyncEventEnvelopeDto[]> {
    const envelopes: SyncEventEnvelopeDto[] = [];
    const { afterSequence, baseSequence } =
      this.syncConfig.getCloudSequenceBase();

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      let prevSeq: number | null = null;

      if (i > 0 && rows[i - 1].sequenceNumber === row.sequenceNumber - 1n) {
        prevSeq = Number(rows[i - 1].sequenceNumber);
      } else {
        const predecessor = await this.prisma.syncOutboxEvent.findFirst({
          where: {
            ...this.syncConfig.getOutboxScope(),
            originId,
            generation,
            sequenceNumber: {
              gt: BigInt(afterSequence),
              lt: row.sequenceNumber,
            },
          },
          orderBy: { sequenceNumber: 'desc' },
          select: { sequenceNumber: true },
        });
        // El primer evento para una nube nueva continúa desde lo que ella ya tenía.
        prevSeq = predecessor
          ? Number(predecessor.sequenceNumber)
          : baseSequence || null;
      }

      envelopes.push({
        eventId: row.id,
        sequenceNumber: Number(row.sequenceNumber),
        previousCommittedSequence: prevSeq,
        schemaVersion: row.schemaVersion,
        entityType: row.entityType as SyncEntityType,
        entityId: row.entityId,
        operation: row.operation as SyncOperationType,
        entityVersionAt: row.entityVersionAt.toISOString(),
        businessDate: row.businessDate,
        payload: (row.payload ?? {}) as Record<string, unknown>,
      });
    }

    await this.attachUserCredentials(envelopes);
    return envelopes;
  }

  /**
   * Las credenciales cifradas se leen al enviar y no se guardan en la cola, para que no
   * queden copias en SyncOutboxEvent ni en la Bandeja de Conciliación.
   */
  async attachUserCredentials(
    envelopes: SyncEventEnvelopeDto[],
  ): Promise<void> {
    const targets = envelopes.filter(
      (event) => event.entityType === 'USER' && event.operation !== 'DELETE',
    );
    if (targets.length === 0) return;

    const users = await this.prisma.user.findMany({
      where: { id: { in: targets.map((event) => event.entityId) } },
      select: {
        id: true,
        passwordHash: true,
        pinHash: true,
        pinLookup: true,
        secondFactorSecret: true,
        secondFactorRecovery: true,
      },
    });
    const byId = new Map(users.map((user) => [user.id, user]));
    for (const event of targets) {
      const user = byId.get(event.entityId);
      if (!user) continue;
      const credentials: UserCredentialsSyncV1 = {
        passwordHash: user.passwordHash,
        pinHash: user.pinHash,
        pinLookup: user.pinLookup,
        pinPepperFingerprint: this.pinHasher?.pepperFingerprint() ?? null,
        secondFactor: {
          secret: user.secondFactorSecret,
          recovery: user.secondFactorRecovery,
        },
      };
      event.payload = { ...event.payload, credentials };
    }
  }

  /** Crea el registro de esta generación en la nube antes del primer cambio. */
  async announceGeneration(generation: number): Promise<void> {
    const url = this.syncConfig.getSenderBaseUrl();
    const token = this.syncConfig.getSenderToken();
    if (!url || !token) throw new Error('Sincronización remota no configurada.');
    await this.transport.sendBatch(url, token, {
      contractVersion: SYNC_CONTRACT_VERSION,
      originId: this.syncConfig.getOriginId(),
      generation,
      sentAt: new Date().toISOString(),
      events: [],
    });
  }

  async pruneConfirmedEvents(now = new Date()): Promise<number> {
    const retentionDays = this.syncConfig.getRetentionDays();
    const cutoff = new Date(
      now.getTime() - retentionDays * 24 * 60 * 60 * 1000,
    );
    const deleted = await this.prisma.syncOutboxEvent.deleteMany({
      where: {
        ...this.syncConfig.getOutboxScope(),
        status: SyncOutboxStatus.CONFIRMED,
        confirmedAt: { lt: cutoff },
      },
    });
    if (deleted.count > 0) {
      this.logger.log(
        `Depurados ${deleted.count} eventos confirmados de SyncOutboxEvent (> ${retentionDays} días).`,
      );
    }
    return deleted.count;
  }

  async retryFailedEvents(eventIds?: string[]): Promise<number> {
    const updated = await this.prisma.syncOutboxEvent.updateMany({
      where: {
        status: SyncOutboxStatus.FAILED,
        ...(eventIds?.length ? { id: { in: eventIds } } : {}),
      },
      data: {
        status: SyncOutboxStatus.PENDING,
        nextRetryAt: new Date(),
      },
    });
    return updated.count;
  }
}
