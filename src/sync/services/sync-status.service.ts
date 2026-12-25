import { Injectable, Optional } from '@nestjs/common';
import { SyncOutboxStatus } from '@prisma/client';
import { PinHasherService } from '../../common/security/pin-hasher.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { SyncReceiverProfileDto } from '../dto/cloud-connection.dto';
import type {
  SyncFreshnessStatus,
  SyncPeerStatusDto,
  SyncRemoteCheckpointDto,
  SyncSenderHealth,
  SyncStatusResponseDto,
} from '../dto/sync-status.dto';
import { SYNC_ENTITY_TYPES } from '../entities/sync-payload.types';
import {
  advanceCheckpointWatermark,
  parsePendingGapState,
} from '../validators/sync-gap-detector';
import { SyncConfigService } from './sync-config.service';
import { SyncSenderService } from './sync-sender.service';
import { WriteAuthorityService } from './write-authority.service';

// La nube puede tardar en despertar tras un período sin uso.
const PEER_PROBE_TIMEOUT_MS = 20_000;

export function evaluateCheckpointFreshness(params: {
  lastBatchReceivedAt: Date | null;
  hasPendingGaps: boolean;
  hasActiveError: boolean;
  staleSeconds: number;
  unknownSeconds: number;
  now?: Date;
}): {
  ageSinceLastBatchSeconds: number | null;
  freshnessStatus: SyncFreshnessStatus;
} {
  const now = params.now ?? new Date();
  if (!params.lastBatchReceivedAt) {
    return {
      ageSinceLastBatchSeconds: null,
      freshnessStatus: 'UNKNOWN',
    };
  }

  const ageSeconds = Math.max(
    0,
    Math.floor((now.getTime() - params.lastBatchReceivedAt.getTime()) / 1000),
  );

  if (ageSeconds >= params.unknownSeconds) {
    return {
      ageSinceLastBatchSeconds: ageSeconds,
      freshnessStatus: 'UNKNOWN',
    };
  }

  if (
    params.hasPendingGaps ||
    params.hasActiveError ||
    ageSeconds > params.staleSeconds
  ) {
    return {
      ageSinceLastBatchSeconds: ageSeconds,
      freshnessStatus: 'DELAYED',
    };
  }

  return {
    ageSinceLastBatchSeconds: ageSeconds,
    freshnessStatus: 'UP_TO_DATE',
  };
}

@Injectable()
export class SyncStatusService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly syncConfig: SyncConfigService,
    private readonly sender: SyncSenderService,
    @Optional() private readonly writeAuthority?: WriteAuthorityService,
    @Optional() private readonly pinHasher?: PinHasherService,
  ) {}

  async getReceiverProfile(
    originId: string,
    generation: number,
  ): Promise<SyncReceiverProfileDto> {
    const [checkpoints, order] = await Promise.all([
      this.getCheckpoints(),
      this.prisma.order.findFirst({ select: { id: true } }),
    ]);
    const checkpoint = checkpoints.find(
      (item) => item.originId === originId && item.generation === generation,
    );
    const authority = this.writeAuthority?.getSnapshot();
    return {
      nodeOriginId: this.syncConfig.getOriginId(),
      operationalMode:
        authority?.operationalMode ?? this.syncConfig.getOperationalMode(),
      writeEnabled: authority?.writeEnabled ?? false,
      activeOriginId: authority?.activeOriginId ?? null,
      generation: authority?.generation ?? this.syncConfig.getGeneration(),
      supportedEntityTypes: [...SYNC_ENTITY_TYPES],
      pinPepperFingerprint: this.pinHasher?.pepperFingerprint() ?? null,
      checkpoint: checkpoint
        ? {
            contiguousSequence: checkpoint.contiguousSequence,
            highestSequenceSeen: checkpoint.highestSequenceSeen,
          }
        : null,
      hasOrders: order !== null,
      supportsCloudOnly: true,
      priorOriginId: authority?.priorOriginId ?? null,
    };
  }

  /** Sólo el local conoce la dirección de la nube; en la nube responde `configured: false`. */
  async getPeerStatus(): Promise<SyncPeerStatusDto> {
    const configured = Boolean(
      this.writeAuthority &&
      this.syncConfig.getRemoteBaseUrl() &&
      this.syncConfig.getSharedToken(),
    );
    const remote = configured
      ? await this.writeAuthority
          ?.probeRemoteAuthority(PEER_PROBE_TIMEOUT_MS)
          .catch(() => null)
      : null;
    return {
      configured,
      reachable: Boolean(remote),
      operationalMode: remote?.operationalMode ?? null,
      writeEnabled: remote?.writeEnabled ?? null,
      checkedAt: new Date().toISOString(),
    };
  }

  async getCheckpoints(now = new Date()): Promise<SyncRemoteCheckpointDto[]> {
    const rows = await this.prisma.syncOriginCheckpoint.findMany({
      orderBy: [{ originId: 'asc' }, { generation: 'desc' }],
    });
    const thresholds = this.syncConfig.getFreshnessThresholdsSeconds();

    return rows.map((cp) => {
      const gapState = parsePendingGapState(cp.pendingGaps);
      const watermark = advanceCheckpointWatermark({
        contiguousSequence: Number(cp.contiguousSequence),
        highestSequenceSeen: Number(cp.highestSequenceSeen),
        priorState: gapState,
        incomingEvents: [],
        nowIso: now.toISOString(),
      });
      const referenceTime = cp.lastHeartbeatAt ?? cp.lastBatchReceivedAt;
      const freshness = evaluateCheckpointFreshness({
        lastBatchReceivedAt: referenceTime,
        hasPendingGaps: watermark.visibleGaps.length > 0,
        hasActiveError: Boolean(cp.lastError),
        staleSeconds: thresholds.staleSeconds,
        unknownSeconds: thresholds.unknownSeconds,
        now,
      });

      return {
        originId: cp.originId,
        generation: cp.generation,
        contiguousSequence: watermark.contiguousSequence,
        highestSequenceSeen: watermark.highestSequenceSeen,
        appliedEventsCount: cp.appliedEventsCount,
        supersededEventsCount: cp.supersededEventsCount,
        lastEventTimestamp: cp.lastEventTimestamp
          ? cp.lastEventTimestamp.toISOString()
          : null,
        lastBatchReceivedAt: cp.lastBatchReceivedAt
          ? cp.lastBatchReceivedAt.toISOString()
          : null,
        ageSinceLastBatchSeconds: freshness.ageSinceLastBatchSeconds,
        freshnessStatus: freshness.freshnessStatus,
        pendingGaps: watermark.visibleGaps,
        lastError: cp.lastError,
        lastErrorAt: cp.lastErrorAt ? cp.lastErrorAt.toISOString() : null,
      };
    });
  }

  async getStatus(now = new Date()): Promise<SyncStatusResponseDto> {
    const scope = this.syncConfig.getOutboxScope();
    const [
      pendingCount,
      failedCount,
      confirmedRetainedCount,
      oldestPending,
      latestConfirmedRow,
      checkpoints,
    ] = await Promise.all([
      this.prisma.syncOutboxEvent.count({
        where: { ...scope, status: SyncOutboxStatus.PENDING },
      }),
      this.prisma.syncOutboxEvent.count({
        where: { ...scope, status: SyncOutboxStatus.FAILED },
      }),
      this.prisma.syncOutboxEvent.count({
        where: { ...scope, status: SyncOutboxStatus.CONFIRMED },
      }),
      this.prisma.syncOutboxEvent.findFirst({
        where: { ...scope, status: SyncOutboxStatus.PENDING },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true, lastError: true },
      }),
      this.prisma.syncOutboxEvent.findFirst({
        where: { ...scope, status: SyncOutboxStatus.CONFIRMED },
        orderBy: { confirmedAt: 'desc' },
        select: { confirmedAt: true },
      }),
      this.getCheckpoints(now),
    ]);

    const runtime = this.sender.getRuntimeStats();
    const senderEnabled = this.syncConfig.isSenderEnabled();
    const lastConfirmedAt =
      runtime.lastConfirmedAt ?? latestConfirmedRow?.confirmedAt ?? null;

    let senderHealth: SyncSenderHealth = 'DISABLED';
    if (senderEnabled) {
      if (failedCount > 0) {
        senderHealth = 'BLOCKED_BY_FAILED_EVENT';
      } else if (runtime.consecutiveFailures > 0) {
        senderHealth = 'RETRYING_TRANSIENT';
      } else if (pendingCount > 0) {
        senderHealth = 'SENDING_BACKLOG';
      } else {
        senderHealth = 'IDLE_UP_TO_DATE';
      }
    }

    const oldestPendingAgeSeconds = oldestPending
      ? Math.max(
          0,
          Math.floor(
            (now.getTime() - oldestPending.createdAt.getTime()) / 1000,
          ),
        )
      : null;

    return {
      role: this.syncConfig.getRole(),
      serverTimestamp: now.toISOString(),
      outbox: {
        enabled: this.syncConfig.isOutboxCaptureEnabled(),
        originId: this.syncConfig.getOriginId(),
        generation: this.syncConfig.getGeneration(),
        remoteConfigured: senderEnabled,
        pendingCount,
        failedCount,
        confirmedRetainedCount,
        oldestPendingAt: oldestPending
          ? oldestPending.createdAt.toISOString()
          : null,
        oldestPendingAgeSeconds,
        lastConfirmedAt: lastConfirmedAt
          ? lastConfirmedAt.toISOString()
          : null,
        lastAttemptAt: runtime.lastAttemptAt
          ? runtime.lastAttemptAt.toISOString()
          : null,
        consecutiveFailures: runtime.consecutiveFailures,
        lastError: runtime.lastError ?? oldestPending?.lastError ?? null,
        senderHealth,
      },
      checkpoints,
    };
  }
}
