import * as path from 'node:path';
import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { MAX_SYNC_BATCH_EVENTS } from '../dto/sync-batch.dto';
import {
  CloudConnectionStore,
  type CloudConnection,
} from './cloud-connection.store';

export type SyncNodeRole = 'sender' | 'receiver' | 'bidirectional';
export type PosOperationalMode =
  | 'local'
  | 'read_only_query'
  /** «Solo nube»: la nube vende sin servidor local. */
  | 'cloud_primary'
  | 'contingency'
  | 'recovery'
  | 'fenced_isolated'
  | 'uncertain_blocked';

@Injectable()
export class SyncConfigService {
  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly cloudConnection?: CloudConnectionStore,
  ) {}

  /** Lo configurado desde el programa prevalece sobre SYNC_REMOTE_URL y SYNC_SHARED_TOKEN. */
  private getProgramConnection(): CloudConnection | null {
    if (this.getRole() !== 'sender' || this.isCatalogOnly()) return null;
    return this.cloudConnection?.get() ?? null;
  }

  isLocalOnly(): boolean {
    return this.getProgramConnection()?.mode === 'LOCAL_ONLY';
  }

  /** Este servidor local cedió la venta a la nube, o está trayendo sus datos. */
  isCloudOnly(): boolean {
    return this.getProgramConnection()?.mode === 'CLOUD_ONLY';
  }

  isCloudConnectionUnreadable(): boolean {
    return (
      this.getRole() === 'sender' &&
      !this.isCatalogOnly() &&
      (this.cloudConnection?.isUnreadable() ?? false)
    );
  }

  /**
   * Sin nube, la cola crecería sin destino: al conectar una se envían los datos completos.
   * Sólo se conservan las eliminaciones, que no podrían reconstruirse después.
   */
  capturesOnlyDeletions(): boolean {
    return this.isLocalOnly();
  }

  /** Tramo de la cola que corresponde a la nube actual. */
  getCloudSequenceBase(): { afterSequence: number; baseSequence: number } {
    const connection = this.getProgramConnection();
    return {
      afterSequence: connection?.afterSequence ?? 0,
      baseSequence: connection?.baseSequence ?? 0,
    };
  }

  getRole(): SyncNodeRole {
    const raw = (
      this.config.get<string>('SYNC_ROLE') ||
      process.env.SYNC_ROLE ||
      'sender'
    )
      .trim()
      .toLowerCase();
    if (raw === 'receiver' || raw === 'bidirectional') {
      return raw;
    }
    return 'sender';
  }

  getOperationalMode(): PosOperationalMode {
    const raw = (
      this.config.get<string>('POS_OPERATIONAL_MODE') ||
      process.env.POS_OPERATIONAL_MODE ||
      ''
    )
      .trim()
      .toLowerCase();
    if (raw === 'read_only_query' || raw === 'consulta') {
      return 'read_only_query';
    }
    if (raw === 'contingency' || raw === 'contingencia') {
      return 'contingency';
    }
    if (raw === 'recovery' || raw === 'recuperacion') {
      return 'recovery';
    }
    if (raw === 'fenced_isolated' || raw === 'aislado') {
      return 'fenced_isolated';
    }
    if (raw === 'uncertain_blocked') {
      return 'uncertain_blocked';
    }
    if (raw === 'local') {
      return 'local';
    }
    // Cuando Heroku opera como receptor de sincronización (SYNC_ROLE=receiver),
    // entra por defecto en modo consulta de solo lectura y bloquea escrituras operativas.
    return this.getRole() === 'receiver' ? 'read_only_query' : 'local';
  }

  isOutboxCaptureEnabled(): boolean {
    const explicit =
      this.config.get<string>('SYNC_OUTBOX_ENABLED') ??
      process.env.SYNC_OUTBOX_ENABLED;
    if (explicit !== undefined && explicit.trim() !== '') {
      return explicit.trim().toLowerCase() === 'true';
    }
    // En modo 'receiver' puro (Heroku en consulta), las lecturas/recepción no encolan outbox
    return this.getRole() !== 'receiver';
  }

  isSenderEnabled(): boolean {
    const role = this.getRole();
    if (role === 'receiver') return false;
    return Boolean(this.getSenderBaseUrl() && this.getSenderToken());
  }

  // Un destino de catálogo no participa en la autoridad de caja ni en recuperación.
  isCatalogOnly(): boolean {
    return Boolean(this.config.get<string>('SYNC_CATALOG_REMOTE_URL')?.trim());
  }

  getSenderBaseUrl(): string | null {
    const url = this.config.get<string>('SYNC_CATALOG_REMOTE_URL')?.trim();
    if (!url) return this.getRemoteBaseUrl();
    if (this.getRemoteBaseUrl()) {
      throw new Error(
        'Configura solo una URL de sincronización, general o de catálogo.',
      );
    }
    return this.validateRemoteUrl(url);
  }

  getSenderToken(): string | null {
    if (!this.isCatalogOnly()) return this.getSharedToken();
    const token = this.config.get<string>('SYNC_CATALOG_TOKEN')?.trim();
    return token && token.length >= 24 ? token : null;
  }

  getOutboxScope(): Prisma.SyncOutboxEventWhereInput {
    if (!this.isCatalogOnly()) return {};
    return {
      originId: this.getOriginId(),
      generation: this.getGeneration(),
      OR: [
        { entityType: { in: ['KITCHEN', 'CATEGORY', 'PRODUCT'] } },
        { entityType: 'APP_CONFIG', entityId: 'packaging_sizes' },
      ],
    };
  }

  isReceiverEnabled(): boolean {
    const role = this.getRole();
    return (
      (role === 'receiver' || role === 'bidirectional') &&
      Boolean(this.getSharedToken())
    );
  }

  getOriginId(): string {
    return (
      this.config.get<string>('SYNC_ORIGIN_ID') ||
      process.env.SYNC_ORIGIN_ID ||
      'local-primary'
    ).trim();
  }

  getGeneration(): number {
    const raw = Number.parseInt(
      this.config.get<string>('SYNC_GENERATION') ||
        process.env.SYNC_GENERATION ||
        '1',
      10,
    );
    return Number.isInteger(raw) && raw >= 1 ? raw : 1;
  }

  getRemoteBaseUrl(): string | null {
    if (this.isLocalOnly() || this.isCloudConnectionUnreadable()) return null;
    const connection = this.getProgramConnection();
    if (connection?.url) return this.validateRemoteUrl(connection.url);
    const raw = (
      this.config.get<string>('SYNC_REMOTE_URL') ||
      process.env.SYNC_REMOTE_URL ||
      ''
    ).trim();
    return this.validateRemoteUrl(raw);
  }

  validateRemoteUrl(raw: string): string | null {
    if (!raw) return null;
    const parsed = new URL(raw);
    const allowInsecureLocal =
      (
        this.config.get<string>('SYNC_ALLOW_INSECURE_LOCALHOST') ||
        process.env.SYNC_ALLOW_INSECURE_LOCALHOST ||
        ''
      )
        .trim()
        .toLowerCase() === 'true';
    const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(
      parsed.hostname,
    );

    if (
      parsed.protocol !== 'https:' &&
      !(allowInsecureLocal && parsed.protocol === 'http:' && isLoopback)
    ) {
      throw new Error(
        'SYNC_REMOTE_URL debe usar HTTPS (o HTTP en localhost sólo con SYNC_ALLOW_INSECURE_LOCALHOST=true para pruebas).',
      );
    }
    return parsed.href.replace(/\/+$/, '');
  }

  getSharedToken(): string | null {
    const token = (
      this.getProgramConnection()?.token ||
      this.config.get<string>('SYNC_SHARED_TOKEN') ||
      process.env.SYNC_SHARED_TOKEN ||
      ''
    ).trim();
    return token.length >= 24 ? token : null;
  }

  getBatchSize(): number {
    const raw = Number.parseInt(
      this.config.get<string>('SYNC_BATCH_SIZE') ||
        process.env.SYNC_BATCH_SIZE ||
        '50',
      10,
    );
    if (!Number.isInteger(raw) || raw < 1) return 50;
    return Math.min(raw, MAX_SYNC_BATCH_EVENTS);
  }

  getBaseBackoffMs(): number {
    const raw = Number.parseInt(
      this.config.get<string>('SYNC_RETRY_BASE_MS') ||
        process.env.SYNC_RETRY_BASE_MS ||
        '5000',
      10,
    );
    return Number.isInteger(raw) && raw >= 500 ? raw : 5000;
  }

  getMaxBackoffMs(): number {
    const raw = Number.parseInt(
      this.config.get<string>('SYNC_RETRY_MAX_MS') ||
        process.env.SYNC_RETRY_MAX_MS ||
        '300000',
      10,
    );
    return Number.isInteger(raw) && raw >= 5000 ? raw : 300_000;
  }

  getRetentionDays(): number {
    const raw = Number.parseInt(
      this.config.get<string>('SYNC_OUTBOX_RETENTION_DAYS') ||
        process.env.SYNC_OUTBOX_RETENTION_DAYS ||
        '14',
      10,
    );
    return Number.isInteger(raw) && raw >= 1 ? raw : 14;
  }

  getFreshnessThresholdsSeconds(): { staleSeconds: number; unknownSeconds: number } {
    const staleRaw = Number.parseInt(
      this.config.get<string>('SYNC_FRESHNESS_STALE_SECONDS') ||
        process.env.SYNC_FRESHNESS_STALE_SECONDS ||
        '60',
      10,
    );
    const unknownRaw = Number.parseInt(
      this.config.get<string>('SYNC_FRESHNESS_UNKNOWN_SECONDS') ||
        process.env.SYNC_FRESHNESS_UNKNOWN_SECONDS ||
        '3600',
      10,
    );
    const staleSeconds =
      Number.isInteger(staleRaw) && staleRaw >= 15 ? staleRaw : 60;
    const unknownSeconds =
      Number.isInteger(unknownRaw) && unknownRaw > staleSeconds
        ? unknownRaw
        : Math.max(3600, staleSeconds * 2);
    return { staleSeconds, unknownSeconds };
  }

  getReplicaRetentionMonths(): number {
    const raw = Number.parseInt(
      this.config.get<string>('REPLICA_RETENTION_MONTHS') ||
        process.env.REPLICA_RETENTION_MONTHS ||
        '12',
      10,
    );
    return Number.isInteger(raw) && raw >= 1 && raw <= 120 ? raw : 12;
  }

  getPostgresPlanMaxMb(): number {
    const raw = Number.parseFloat(
      this.config.get<string>('HEROKU_POSTGRES_MAX_MB') ||
        process.env.HEROKU_POSTGRES_MAX_MB ||
        '1024',
    );
    return Number.isFinite(raw) && raw >= 64 ? raw : 1024;
  }

  /**
   * Orden 4: la habilitación de emergencia en Heroku permanece desactivada por defecto
   * (false) mientras se ensayan la retención, la replicación de estado y los bloqueos.
   */
  isContingencyActivationEnabled(): boolean {
    const raw = (
      this.config.get<string>('CONTINGENCY_ACTIVATION_ENABLED') ||
      process.env.CONTINGENCY_ACTIVATION_ENABLED ||
      'false'
    )
      .trim()
      .toLowerCase();
    return raw === 'true';
  }

  getIsolationFenceFilePath(): string {
    const configured = (
      this.config.get<string>('POS_ISOLATION_FENCE_FILE') ||
      process.env.POS_ISOLATION_FENCE_FILE ||
      ''
    ).trim();
    if (configured) {
      return path.resolve(configured);
    }
    return path.resolve(process.cwd(), '.pos-write-authority-fence.json');
  }

  getStartupAuthorityProbeTimeoutMs(): number {
    const raw = Number.parseInt(
      this.config.get<string>('SYNC_STARTUP_PROBE_TIMEOUT_MS') ||
        process.env.SYNC_STARTUP_PROBE_TIMEOUT_MS ||
        '5000',
      10,
    );
    return Number.isInteger(raw) && raw >= 500 && raw <= 30_000 ? raw : 5000;
  }
}
