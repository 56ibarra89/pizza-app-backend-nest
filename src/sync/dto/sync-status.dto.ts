export type SyncSenderHealth =
  | 'DISABLED'
  | 'IDLE_UP_TO_DATE'
  | 'SENDING_BACKLOG'
  | 'RETRYING_TRANSIENT'
  | 'BLOCKED_BY_FAILED_EVENT';

export type SyncFreshnessStatus = 'UP_TO_DATE' | 'DELAYED' | 'UNKNOWN';

export interface SyncOutboxSummaryDto {
  enabled: boolean;
  originId: string;
  generation: number;
  remoteConfigured: boolean;
  pendingCount: number;
  failedCount: number;
  confirmedRetainedCount: number;
  oldestPendingAt: string | null;
  oldestPendingAgeSeconds: number | null;
  lastConfirmedAt: string | null;
  lastAttemptAt: string | null;
  consecutiveFailures: number;
  lastError: string | null;
  senderHealth: SyncSenderHealth;
}

export interface SyncRemoteCheckpointDto {
  originId: string;
  generation: number;
  contiguousSequence: number;
  highestSequenceSeen: number;
  appliedEventsCount: number;
  supersededEventsCount: number;
  lastEventTimestamp: string | null;
  lastBatchReceivedAt: string | null;
  ageSinceLastBatchSeconds: number | null;
  freshnessStatus: SyncFreshnessStatus;
  pendingGaps: Array<{
    afterSequence: number;
    missingThroughSequence: number;
    detectedAt: string;
  }>;
  lastError: string | null;
  lastErrorAt: string | null;
}

/** Estado del servidor remoto, consultado en el momento por el servidor que envía. */
export interface SyncPeerStatusDto {
  configured: boolean;
  reachable: boolean;
  operationalMode: string | null;
  writeEnabled: boolean | null;
  checkedAt: string;
}

export interface SyncStatusResponseDto {
  role: 'sender' | 'receiver' | 'bidirectional';
  serverTimestamp: string;
  outbox: SyncOutboxSummaryDto;
  checkpoints: SyncRemoteCheckpointDto[];
}
