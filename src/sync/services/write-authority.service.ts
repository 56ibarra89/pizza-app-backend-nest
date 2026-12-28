import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma, SyncOutboxStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  validateContingencyCorrelativoSafety,
  type CorrelativoRangeCandidate,
} from '../validators/contingency-correlativo.validator';
import {
  SyncConfigService,
  type PosOperationalMode,
} from './sync-config.service';

export type ContingencyCapability =
  | 'orders'
  | 'kitchen'
  | 'cash'
  | 'payments'
  | 'cancellations'
  | 'invoicing';

export interface ContingencyAllowedOperations {
  orders: boolean;
  kitchen: boolean;
  cash: boolean;
  payments: boolean;
  cancellations: boolean;
  invoicing: boolean;
}

export type IsolationConfirmationMethod =
  | 'API_FENCED_VERIFIED'
  | 'PHYSICAL_POWER_OFF_ATTESTED';

export interface RemoteAuthorityProbe {
  operationalMode: PosOperationalMode;
  writeEnabled?: boolean;
  activeOriginId: string | null;
  generation: number;
  /** Ausente en una nube con una versión anterior. */
  credentialKeyFingerprint?: string | null;
}

export interface DiskFenceRecord {
  locked: boolean;
  mode: 'fenced_isolated' | 'recovery';
  fenceToken: string;
  fencedAt: string;
  authorizedBy: string;
  reason: string;
  finalCommittedSequence: number | null;
}

export interface WriteAuthoritySnapshotDto {
  nodeOriginId: string;
  nodeRole: string;
  operationalMode: PosOperationalMode;
  writeEnabled: boolean;
  isDraining: boolean;
  inFlightWrites: number;
  activeOriginId: string | null;
  generation: number;
  priorOriginId: string | null;
  priorGeneration: number | null;
  priorContiguousSequence: number | null;
  isolationConfirmed: boolean;
  isolationMethod: string | null;
  authorizedBy: string | null;
  authorizedAt: string | null;
  incidentNotes: string | null;
  contingencyFeatureEnabled: boolean;
  allowedOperations: ContingencyAllowedOperations;
  contingencyCorrelativoId: string | null;
  uncertainTableIds: string[];
  uncertainShiftIds: string[];
  fenceToken: string | null;
  fencedAt: string | null;
  diskFenceActive: boolean;
}

export const DEFAULT_CONTINGENCY_ALLOWED_OPERATIONS: ContingencyAllowedOperations =
  {
    orders: true,
    kitchen: true,
    cash: true,
    payments: false,
    cancellations: false,
    invoicing: false,
  };

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
}

function parseAllowedOperations(raw: unknown): ContingencyAllowedOperations {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_CONTINGENCY_ALLOWED_OPERATIONS };
  }
  const rec = raw as Record<string, unknown>;
  return {
    orders: rec.orders === true,
    kitchen: rec.kitchen === true,
    cash: rec.cash === true,
    payments: rec.payments === true,
    cancellations: rec.cancellations === true,
    invoicing: rec.invoicing === true,
  };
}

@Injectable()
export class WriteAuthorityService implements OnModuleInit {
  private readonly logger = new Logger(WriteAuthorityService.name);
  private initialized = false;
  private isDraining = false;
  private isRecheckingAuthority = false;
  private inFlightWrites = 0;
  private drainResolvers: Array<() => void> = [];

  private cachedMode: PosOperationalMode;
  private cachedWriteEnabled: boolean;
  private cachedGeneration: number;
  private cachedActiveOriginId: string | null;
  private cachedPriorOriginId: string | null = null;
  private cachedPriorGeneration: number | null = null;
  private cachedPriorContiguousSequence: number | null = null;
  private cachedIsolationConfirmed = false;
  private cachedIsolationMethod: string | null = null;
  private cachedAuthorizedBy: string | null = null;
  private cachedAuthorizedAt: Date | null = null;
  private cachedIncidentNotes: string | null = null;
  private cachedAllowedOperations: ContingencyAllowedOperations = {
    ...DEFAULT_CONTINGENCY_ALLOWED_OPERATIONS,
  };
  private cachedContingencyCorrelativoId: string | null = null;
  private cachedUncertainTableIds = new Set<string>();
  private cachedUncertainShiftIds = new Set<string>();
  private cachedFenceToken: string | null = null;
  private cachedFencedAt: Date | null = null;
  private copyToLocalActive = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly syncConfig: SyncConfigService,
  ) {
    const initialMode = this.syncConfig.getOperationalMode();
    this.cachedMode = initialMode;
    this.cachedGeneration = this.syncConfig.getGeneration();
    this.cachedWriteEnabled = initialMode === 'local';
    this.cachedActiveOriginId =
      initialMode === 'local' ? this.syncConfig.getOriginId() : null;
  }

  async onModuleInit(): Promise<void> {
    const isJestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.JEST_WORKER_ID);
    await this.initializeAuthorityOnStartup({
      skipRemoteProbe: isJestEnv,
    });
  }

  private hasPersistenceSupport(): boolean {
    const client = this.prisma as unknown as {
      writeAuthorityState?: { findUnique?: unknown; upsert?: unknown };
    };
    return (
      typeof client?.writeAuthorityState?.findUnique === 'function' &&
      typeof client?.writeAuthorityState?.upsert === 'function'
    );
  }

  readDiskFence(): DiskFenceRecord | null {
    try {
      const fencePath = this.syncConfig.getIsolationFenceFilePath();
      if (!fs.existsSync(fencePath)) return null;
      const parsed = JSON.parse(
        fs.readFileSync(fencePath, 'utf8').replace(/^\uFEFF/, ''),
      ) as DiskFenceRecord;
      if (parsed && parsed.locked === true) {
        return parsed;
      }
      return null;
    } catch (err) {
      this.logger.warn(
        `No se pudo leer archivo de aislamiento local; manteniendo bloqueo preventivo: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return {
        locked: true,
        mode: 'recovery',
        fenceToken: 'corrupted-fence-lock',
        fencedAt: new Date().toISOString(),
        authorizedBy: 'system',
        reason: 'Archivo de bloqueo local ilegible o corrupto al arrancar.',
        finalCommittedSequence: null,
      };
    }
  }

  private writeDiskFence(record: DiskFenceRecord): void {
    const fencePath = this.syncConfig.getIsolationFenceFilePath();
    fs.mkdirSync(path.dirname(fencePath), { recursive: true });
    fs.writeFileSync(fencePath, JSON.stringify(record, null, 2), 'utf8');
  }

  private clearDiskFence(): void {
    const fencePath = this.syncConfig.getIsolationFenceFilePath();
    if (fs.existsSync(fencePath)) {
      fs.unlinkSync(fencePath);
    }
  }

  async initializeAuthorityOnStartup(options?: {
    skipRemoteProbe?: boolean;
    remoteProbeFn?: () => Promise<RemoteAuthorityProbe>;
  }): Promise<WriteAuthoritySnapshotDto> {
    const envMode = this.syncConfig.getOperationalMode();
    const role = this.syncConfig.getRole();
    const originId = this.syncConfig.getOriginId();

    const diskFence = this.readDiskFence();
    const persisted = this.hasPersistenceSupport()
      ? await this.prisma.writeAuthorityState.findUnique({
          where: { id: 'singleton' },
        })
      : null;

    if (persisted) {
      this.hydrateFromRow(persisted);
    } else {
      this.cachedMode = envMode;
      this.cachedGeneration = this.syncConfig.getGeneration();
      this.cachedWriteEnabled = envMode === 'local';
      this.cachedActiveOriginId = envMode === 'local' ? originId : null;
    }

    // 1. El archivo de aislamiento en disco siempre prevalece tras reinicios en el servidor local
    if (diskFence?.locked) {
      this.cachedMode = diskFence.mode;
      this.cachedWriteEnabled = false;
      this.cachedFenceToken = diskFence.fenceToken;
      this.cachedFencedAt = new Date(diskFence.fencedAt);
      this.cachedAuthorizedBy = diskFence.authorizedBy;
      this.cachedIncidentNotes = diskFence.reason;
      await this.persistCurrentState();
      this.initialized = true;
      return this.getSnapshot();
    }

    // 2. Si la variable de entorno exige recuperación o aislamiento explícito
    if (envMode === 'fenced_isolated' || envMode === 'recovery') {
      this.cachedMode = envMode;
      this.cachedWriteEnabled = false;
      await this.persistCurrentState();
      this.initialized = true;
      return this.getSnapshot();
    }

    // 3. Si la base ya registraba aislamiento, recuperación o autoridad incierta, conservar bloqueo al reiniciar
    if (
      persisted &&
      (persisted.operationalMode === 'fenced_isolated' ||
        persisted.operationalMode === 'recovery' ||
        persisted.operationalMode === 'uncertain_blocked')
    ) {
      // Si volvió a encender después de haber sido aislado, pasa a modo recuperación bloqueado
      this.cachedMode =
        persisted.operationalMode === 'fenced_isolated'
          ? 'recovery'
          : (persisted.operationalMode as PosOperationalMode);
      this.cachedWriteEnabled = false;
      if (this.cachedMode === 'recovery' && persisted.fenceToken) {
        this.writeDiskFence({
          locked: true,
          mode: 'recovery',
          fenceToken: persisted.fenceToken,
          fencedAt: (persisted.fencedAt ?? new Date()).toISOString(),
          authorizedBy: persisted.authorizedBy ?? 'system',
          reason:
            persisted.incidentNotes ??
            'Reinicio posterior a aislamiento local; requiere conciliación.',
          finalCommittedSequence: persisted.priorContiguousSequence
            ? Number(persisted.priorContiguousSequence)
            : null,
        });
      }
      await this.persistCurrentState();
      this.initialized = true;
      return this.getSnapshot();
    }

    // 4. Nodo receptor (Heroku): permanece en consulta salvo «Solo nube» o contingencia persistidas
    if (role === 'receiver') {
      if (persisted?.operationalMode === 'cloud_primary') {
        this.cachedMode = 'cloud_primary';
        this.cachedWriteEnabled = persisted.writeEnabled;
      } else if (
        persisted?.operationalMode === 'contingency' &&
        persisted.writeEnabled &&
        this.syncConfig.isContingencyActivationEnabled()
      ) {
        this.cachedMode = 'contingency';
        this.cachedWriteEnabled = true;
      } else {
        this.cachedMode = 'read_only_query';
        this.cachedWriteEnabled = false;
      }
      await this.persistCurrentState();
      this.initialized = true;
      return this.getSnapshot();
    }

    // 5. Nodo local con sincronización remota configurada: al REINICIAR verifica si Heroku tomó la autoridad.
    // Una conexión guardada que no puede leerse también requiere confirmación: podría haber una nube activa.
    if (
      (this.syncConfig.isSenderEnabled() ||
        this.syncConfig.isCloudConnectionUnreadable?.()) &&
      !this.syncConfig.isCatalogOnly() &&
      !options?.skipRemoteProbe
    ) {
      try {
        const remote = options?.remoteProbeFn
          ? await options.remoteProbeFn()
          : await this.probeRemoteAuthority();

        this.applyRemoteAuthorityDecision(remote);
      } catch (err) {
        // Reinicio sin conectividad hacia Heroku: autoridad incierta -> requiere confirmación del responsable
        this.logger.warn(
          `Reinicio sin conectividad para verificar autoridad con Heroku (${
            err instanceof Error ? err.message : String(err)
          }). Bloqueando escrituras preventivamente hasta confirmación del responsable.`,
        );
        this.cachedMode = 'uncertain_blocked';
        this.cachedWriteEnabled = false;
        this.cachedIncidentNotes =
          'El servidor local reinició sin acceso a internet para comprobar si Heroku activó contingencia. Requiere confirmación del responsable.';
      }
      await this.persistCurrentState();
      this.initialized = true;
      return this.getSnapshot();
    }

    // 6. Instalación local independiente o entorno de pruebas sin URL remota
    this.cachedMode = envMode;
    this.cachedWriteEnabled = envMode === 'local';
    if (this.cachedWriteEnabled) {
      this.cachedActiveOriginId = originId;
    }
    await this.persistCurrentState();
    this.initialized = true;
    return this.getSnapshot();
  }

  /** Devuelve si el servidor local conserva la autoridad de escritura. */
  private applyRemoteAuthorityDecision(remote: RemoteAuthorityProbe): boolean {
    const originId = this.syncConfig.getOriginId();
    const remoteTookAuthority =
      remote.operationalMode === 'contingency' ||
      (remote.activeOriginId !== null && remote.activeOriginId !== originId) ||
      remote.generation > this.cachedGeneration;

    if (!remoteTookAuthority) {
      this.cachedMode = 'local';
      this.cachedWriteEnabled = true;
      this.cachedActiveOriginId = originId;
      return true;
    }

    const fenceToken = `auto-recovery-${randomUUID()}`;
    this.cachedMode = 'recovery';
    this.cachedWriteEnabled = false;
    this.cachedActiveOriginId = remote.activeOriginId;
    this.cachedFenceToken = fenceToken;
    this.cachedFencedAt = new Date();
    this.cachedIncidentNotes =
      'Heroku asumió la autoridad de escritura mientras el servidor local estuvo apagado. Arranque bloqueado en modo recuperación.';
    this.writeDiskFence({
      locked: true,
      mode: 'recovery',
      fenceToken,
      fencedAt: this.cachedFencedAt.toISOString(),
      authorizedBy: 'startup-authority-probe',
      reason: this.cachedIncidentNotes,
      finalCommittedSequence: null,
    });
    return false;
  }

  /**
   * Un arranque sin internet queda bloqueado. Mientras siga así, vuelve a consultar a Heroku y
   * aplica la misma decisión del arranque; sin respuesta, conserva el bloqueo.
   */
  @Cron(CronExpression.EVERY_30_SECONDS)
  async recheckUncertainAuthority(
    remoteProbeFn: () => Promise<RemoteAuthorityProbe> = () =>
      this.probeRemoteAuthority(),
  ): Promise<void> {
    if (
      this.isRecheckingAuthority ||
      this.cachedMode !== 'uncertain_blocked' ||
      !this.initialized ||
      !this.syncConfig.isSenderEnabled() ||
      this.syncConfig.isCatalogOnly()
    ) {
      return;
    }

    this.isRecheckingAuthority = true;
    try {
      const remote = await remoteProbeFn().catch(() => null);
      // El responsable pudo confirmar la autoridad mientras se esperaba la respuesta
      if (!remote || this.getOperationalMode() !== 'uncertain_blocked') return;

      const keepsAuthority = this.applyRemoteAuthorityDecision(remote);
      if (keepsAuthority) this.cachedIncidentNotes = null;
      await this.persistCurrentState();
      await this.recordTransition({
        fromMode: 'uncertain_blocked',
        toMode: keepsAuthority ? 'local' : 'recovery',
        fromGeneration: this.cachedGeneration,
        toGeneration: this.cachedGeneration,
        activeOriginId: this.cachedActiveOriginId,
        priorContiguousSequence: this.cachedPriorContiguousSequence,
        isolationConfirmed: false,
        actorUsername: 'system',
        reason:
          keepsAuthority
            ? 'Conexión recuperada: Heroku confirmó que no asumió la operación.'
            : 'Conexión recuperada: Heroku había asumido la operación.',
      });
      this.logger.log(
        `Autoridad verificada con Heroku tras recuperar la conexión: ${keepsAuthority ? 'local' : 'recovery'}.`,
      );
    } catch (err) {
      this.logger.error(
        `No se pudo guardar la verificación de autoridad: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      this.isRecheckingAuthority = false;
    }
  }

  async probeRemoteAuthority(
    timeoutMs = this.syncConfig.getStartupAuthorityProbeTimeoutMs(),
  ): Promise<RemoteAuthorityProbe> {
    const baseUrl = this.syncConfig.getRemoteBaseUrl();
    const token = this.syncConfig.getSharedToken();
    if (!baseUrl || !token) {
      throw new Error('Sincronización remota no configurada.');
    }
    const response = await fetch(`${baseUrl}/sync/authority-probe`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} al consultar /sync/authority-probe`);
    }
    return (await response.json()) as RemoteAuthorityProbe;
  }

  getOperationalMode(): PosOperationalMode {
    if (!this.initialized) {
      const diskFence = this.readDiskFence();
      if (diskFence?.locked) {
        return diskFence.mode;
      }
      return this.syncConfig.getOperationalMode();
    }
    return this.cachedMode;
  }

  getEffectiveGeneration(): number {
    return this.initialized
      ? this.cachedGeneration
      : this.syncConfig.getGeneration();
  }

  getEffectiveOriginId(): string {
    return this.syncConfig.getOriginId();
  }

  isOutboxCaptureActiveForCurrentMode(): boolean {
    const mode = this.getOperationalMode();
    if (mode === 'cloud_primary') return true;
    if (mode === 'contingency') {
      // Fase 5.4: en contingencia, Heroku encola todas las operaciones de emergencia en su outbox
      return true;
    }
    if (
      mode === 'read_only_query' ||
      mode === 'fenced_isolated' ||
      mode === 'recovery' ||
      mode === 'uncertain_blocked'
    ) {
      return false;
    }
    return this.syncConfig.isOutboxCaptureEnabled();
  }

  canExecuteAutomatedMutations(): boolean {
    if (this.isDraining) return false;
    const mode = this.getOperationalMode();
    if (mode === 'local') {
      return this.initialized ? this.cachedWriteEnabled : true;
    }
    if (mode === 'cloud_primary') return this.cachedWriteEnabled;
    if (mode === 'contingency') {
      return this.cachedWriteEnabled && this.cachedAllowedOperations.orders;
    }
    return false;
  }

  isCloudPrimary(): boolean {
    return this.getOperationalMode() === 'cloud_primary';
  }

  /**
   * En «Solo nube» no hay a quién enviar: sólo se guardan las eliminaciones, salvo mientras un
   * servidor local está copiando los datos.
   */
  capturesOnlyDeletions(): boolean {
    return this.isCloudPrimary() && !this.copyToLocalActive;
  }

  setCopyToLocalActive(active: boolean): void {
    this.copyToLocalActive = active;
  }

  /** Cierra la entrada de ventas, espera las que están en curso y ejecuta el cambio. */
  async runWithWritesClosed<T>(
    action: () => Promise<T>,
    timeoutMs = 10_000,
  ): Promise<T> {
    if (this.isDraining) {
      throw new ConflictException('Ya hay un cambio de servidor en curso.');
    }
    this.isDraining = true;
    try {
      if (!(await this.waitForInFlightWritesToDrain(timeoutMs))) {
        throw new ServiceUnavailableException(
          'Todavía hay operaciones guardándose. Intenta de nuevo en unos segundos.',
        );
      }
      return await action();
    } finally {
      this.isDraining = false;
    }
  }

  /**
   * La nube pasa a ser el único servidor que vende. La generación sólo avanza: un pedido
   * atrasado que llegue después de cancelarlo trae una generación vieja y se rechaza.
   */
  async assumeCloudPrimary(params: {
    generation: number;
    priorOriginId: string | null;
    priorGeneration: number | null;
    priorContiguousSequence: number | null;
    actorUsername: string;
    reason: string;
  }): Promise<void> {
    const fromMode = this.getOperationalMode();
    const fromGeneration = this.cachedGeneration;
    if (
      fromMode === 'cloud_primary' &&
      params.generation === fromGeneration &&
      params.priorOriginId === this.cachedPriorOriginId
    ) {
      return;
    }
    if (
      this.syncConfig.getRole() !== 'receiver' ||
      fromMode !== 'read_only_query' ||
      params.generation <= fromGeneration
    ) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CLOUD_CANNOT_ASSUME',
        message: 'La nube no puede tomar la venta en su estado actual.',
      });
    }

    this.cachedMode = 'cloud_primary';
    this.cachedWriteEnabled = true;
    this.cachedActiveOriginId = this.syncConfig.getOriginId();
    this.cachedGeneration = params.generation;
    this.cachedPriorOriginId = params.priorOriginId;
    this.cachedPriorGeneration = params.priorGeneration;
    this.cachedPriorContiguousSequence = params.priorContiguousSequence;
    this.cachedAuthorizedBy = params.actorUsername;
    this.cachedAuthorizedAt = new Date();
    this.cachedIncidentNotes = params.reason;
    this.cachedUncertainTableIds.clear();
    this.cachedUncertainShiftIds.clear();
    this.initialized = true;
    try {
      await this.persistCurrentState();
    } catch (err) {
      // Sin quedar guardado, un reinicio la devolvería a consulta con ventas hechas.
      this.cachedMode = 'read_only_query';
      this.cachedWriteEnabled = false;
      this.cachedActiveOriginId = null;
      this.cachedGeneration = fromGeneration;
      throw err;
    }
    await this.recordTransition({
      fromMode,
      toMode: 'cloud_primary',
      fromGeneration,
      toGeneration: params.generation,
      activeOriginId: this.cachedActiveOriginId,
      priorContiguousSequence: params.priorContiguousSequence,
      isolationConfirmed: true,
      actorUsername: params.actorUsername,
      reason: params.reason,
    });
  }

  /** La nube deja de vender. Se puede repetir: siempre termina en consulta y con la generación dada. */
  async releaseCloudPrimary(params: {
    generation: number;
    actorUsername: string;
    reason: string;
  }): Promise<void> {
    const fromMode = this.getOperationalMode();
    if (
      this.syncConfig.getRole() !== 'receiver' ||
      (fromMode !== 'cloud_primary' && fromMode !== 'read_only_query') ||
      params.generation < this.cachedGeneration
    ) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CLOUD_CANNOT_RELEASE',
        message: 'La nube no puede entregar la venta en su estado actual.',
      });
    }
    const fromGeneration = this.cachedGeneration;
    this.cachedMode = 'read_only_query';
    this.cachedWriteEnabled = false;
    this.cachedActiveOriginId = null;
    this.cachedGeneration = params.generation;
    this.cachedAuthorizedBy = params.actorUsername;
    this.cachedAuthorizedAt = new Date();
    this.cachedIncidentNotes = params.reason;
    this.initialized = true;
    await this.persistCurrentState();
    await this.recordTransition({
      fromMode,
      toMode: 'read_only_query',
      fromGeneration,
      toGeneration: params.generation,
      activeOriginId: null,
      priorContiguousSequence: this.cachedPriorContiguousSequence,
      isolationConfirmed: true,
      actorUsername: params.actorUsername,
      reason: params.reason,
    });
  }

  beginInFlightWrite(): () => void {
    this.inFlightWrites += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlightWrites = Math.max(0, this.inFlightWrites - 1);
      if (this.inFlightWrites === 0 && this.drainResolvers.length > 0) {
        const waiters = [...this.drainResolvers];
        this.drainResolvers = [];
        waiters.forEach((resolve) => resolve());
      }
    };
  }

  async waitForInFlightWritesToDrain(timeoutMs = 10_000): Promise<boolean> {
    if (this.inFlightWrites === 0) return true;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(this.inFlightWrites === 0);
      }, timeoutMs);
      this.drainResolvers.push(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  assertHttpWriteAuthorized(params: {
    method: string;
    path: string;
    body?: unknown;
  }): void {
    if (this.isDraining) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'SERVER_AUTHORITY_TRANSITIONING',
        message:
          'El servidor está cerrando su período de escritura y drenando operaciones en curso. Intenta en unos segundos en el servidor autorizado.',
      });
    }

    const mode = this.getOperationalMode();

    if (mode === 'read_only_query') {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'SERVER_IN_READ_ONLY_QUERY_MODE',
        message:
          'Este servidor está en modo de consulta (solo lectura) y rechaza escrituras operativas de negocio.',
      });
    }

    if (mode === 'fenced_isolated' || mode === 'recovery') {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'SERVER_FENCED_OR_IN_RECOVERY',
        message:
          mode === 'fenced_isolated'
            ? 'Este servidor local fue aislado para contingencia y tiene bloqueada toda escritura operativa.'
            : 'Este servidor local se encuentra en modo recuperación. Las terminales deben seguir operando en el servidor autorizado hasta completar la conciliación.',
      });
    }

    if (mode === 'uncertain_blocked') {
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'SERVER_AUTHORITY_UNCERTAIN',
        message:
          'El servidor local reinició sin conectividad para verificar si Heroku asumió la operación. Un responsable debe confirmar la autoridad antes de reabrir caja.',
      });
    }

    if (mode === 'local' || mode === 'cloud_primary') {
      if (this.initialized && !this.cachedWriteEnabled) {
        throw new ForbiddenException({
          statusCode: 403,
          code: 'SERVER_WRITE_DISABLED',
          message: 'La escritura comercial está deshabilitada en este servidor.',
        });
      }
      return;
    }

    // Modo 'contingency': validar alcance de capacidades habilitadas y entidades inciertas
    if (!this.cachedWriteEnabled) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'SERVER_WRITE_DISABLED',
        message: 'El período de contingencia no tiene escritura activa.',
      });
    }

    const requiredCapabilities = this.classifyContingencyCapabilities(
      params.method,
      params.path,
      params.body,
    );
    if (requiredCapabilities === 'BLOCKED_IN_CONTINGENCY') {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'OPERATION_NOT_ALLOWED_IN_CONTINGENCY',
        message:
          'Esta modificación administrativa o de configuración no está permitida durante la operación en contingencia.',
      });
    }

    for (const cap of requiredCapabilities) {
      if (!this.cachedAllowedOperations[cap]) {
        const code =
          cap === 'invoicing'
            ? 'CONTINGENCY_INVOICING_BLOCKED'
            : 'CONTINGENCY_CAPABILITY_DISABLED';
        throw new ForbiddenException({
          statusCode: 403,
          code,
          capability: cap,
          message:
            cap === 'invoicing'
              ? 'La emisión de facturas está bloqueada en contingencia mientras no se valide y habilite una serie/rango sin solapamiento con el servidor local.'
              : `La operación "${cap}" no fue habilitada para este período de contingencia.`,
        });
      }
    }

    this.assertRequestDoesNotTouchUncertainEntities(params.path, params.body);
  }

  assertEntitiesNotMarkedUncertain(params: {
    tableIds?: string[];
    shiftId?: string | null;
  }): void {
    if (this.getOperationalMode() !== 'contingency') return;

    for (const tableId of params.tableIds ?? []) {
      if (this.cachedUncertainTableIds.has(tableId)) {
        throw new ConflictException({
          statusCode: 409,
          code: 'ENTITY_MARKED_FOR_CONTINGENCY_REVIEW',
          entityType: 'MESA',
          entityId: tableId,
          message: `La mesa ${tableId} tiene estado incierto por cambios locales previos sin confirmar y debe revisarse antes de operar sobre ella.`,
        });
      }
    }

    if (params.shiftId && this.cachedUncertainShiftIds.has(params.shiftId)) {
      throw new ConflictException({
        statusCode: 409,
        code: 'ENTITY_MARKED_FOR_CONTINGENCY_REVIEW',
        entityType: 'SHIFT',
        entityId: params.shiftId,
        message: `El turno ${params.shiftId} tiene estado incierto y debe revisarse antes de registrar cobros o movimientos.`,
      });
    }
  }

  private classifyContingencyCapabilities(
    method: string,
    rawPath: string,
    body?: unknown,
  ): ContingencyCapability[] | 'BLOCKED_IN_CONTINGENCY' {
    const cleanPath = rawPath.split('?')[0].replace(/\/+$/, '') || '/';
    const rec =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};

    if (
      cleanPath.endsWith('/finalize') ||
      cleanPath.endsWith('/split-checkout')
    ) {
      return ['payments', 'invoicing'];
    }

    if (cleanPath.startsWith('/orders')) {
      if (cleanPath.includes('/kitchen/hidden-tickets')) {
        return ['kitchen'];
      }
      if (cleanPath.endsWith('/status')) {
        const statusVal = String(rec.status ?? '').toLowerCase();
        if (statusVal === 'cancelled') return ['cancellations'];
        if (statusVal === 'paid') return ['payments', 'invoicing'];
        if (['pending', 'preparing', 'ready'].includes(statusVal)) {
          return ['kitchen'];
        }
        return ['orders'];
      }
      if (
        method.toUpperCase() === 'POST' &&
        cleanPath === '/orders' &&
        String(rec.status ?? '').toLowerCase() === 'paid'
      ) {
        return ['orders', 'payments', 'invoicing'];
      }
      return ['orders'];
    }

    if (cleanPath.startsWith('/mesas') || cleanPath.startsWith('/customers')) {
      return ['orders'];
    }

    if (
      cleanPath.startsWith('/shifts') ||
      cleanPath.startsWith('/cash-expenses')
    ) {
      return ['cash'];
    }

    return 'BLOCKED_IN_CONTINGENCY';
  }

  private assertRequestDoesNotTouchUncertainEntities(
    rawPath: string,
    body?: unknown,
  ): void {
    const cleanPath = rawPath.split('?')[0];
    const rec =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};

    const tableIds: string[] = [];
    if (typeof rec.tableId === 'string') tableIds.push(rec.tableId);
    if (Array.isArray(rec.tableIds)) {
      tableIds.push(...parseStringArray(rec.tableIds));
    }
    if (Array.isArray(rec.linkedTables)) {
      tableIds.push(...parseStringArray(rec.linkedTables));
    }
    const mesaMatch = /^\/mesas\/([^/]+)/.exec(cleanPath);
    if (mesaMatch?.[1] && mesaMatch[1] !== 'floors') {
      tableIds.push(decodeURIComponent(mesaMatch[1]));
    }

    let shiftId: string | null =
      typeof rec.shiftId === 'string' ? rec.shiftId : null;
    const shiftMatch = /^\/shifts\/([^/]+)/.exec(cleanPath);
    if (shiftMatch?.[1] && shiftMatch[1] !== 'open') {
      shiftId = decodeURIComponent(shiftMatch[1]);
    }

    this.assertEntitiesNotMarkedUncertain({ tableIds, shiftId });
  }

  async fenceLocalServer(params: {
    actorUsername: string;
    reason: string;
    drainTimeoutMs?: number;
  }): Promise<{
    snapshot: WriteAuthoritySnapshotDto;
    drainedCleanly: boolean;
    finalCommittedSequence: number | null;
    pendingOutboxCount: number;
  }> {
    if (this.syncConfig.getRole() === 'receiver') {
      throw new BadRequestException(
        'El aislamiento local sólo aplica al servidor local primario.',
      );
    }

    const fromMode = this.getOperationalMode();
    const fromGen = this.cachedGeneration;
    this.isDraining = true;

    let drainedCleanly = true;
    try {
      drainedCleanly = await this.waitForInFlightWritesToDrain(
        params.drainTimeoutMs ?? 10_000,
      );

      const [latestEvent, pendingOutboxCount] = await Promise.all([
        this.prisma.syncOutboxEvent.findFirst({
          orderBy: { sequenceNumber: 'desc' },
          select: { sequenceNumber: true },
        }),
        this.prisma.syncOutboxEvent.count({
          where: {
            status: {
              in: [SyncOutboxStatus.PENDING, SyncOutboxStatus.FAILED],
            },
          },
        }),
      ]);

      const finalCommittedSequence = latestEvent
        ? Number(latestEvent.sequenceNumber)
        : null;
      const fenceToken = `fence-${randomUUID()}`;
      const now = new Date();

      this.cachedMode = 'fenced_isolated';
      this.cachedWriteEnabled = false;
      this.cachedIsolationConfirmed = true;
      this.cachedIsolationMethod = 'API_FENCED_VERIFIED';
      this.cachedAuthorizedBy = params.actorUsername;
      this.cachedAuthorizedAt = now;
      this.cachedIncidentNotes = params.reason;
      this.cachedFenceToken = fenceToken;
      this.cachedFencedAt = now;
      this.cachedPriorContiguousSequence = finalCommittedSequence;
      this.initialized = true;

      this.writeDiskFence({
        locked: true,
        mode: 'fenced_isolated',
        fenceToken,
        fencedAt: now.toISOString(),
        authorizedBy: params.actorUsername,
        reason: params.reason,
        finalCommittedSequence,
      });

      await this.persistCurrentState();
      await this.recordTransition({
        fromMode,
        toMode: 'fenced_isolated',
        fromGeneration: fromGen,
        toGeneration: this.cachedGeneration,
        activeOriginId: null,
        priorContiguousSequence: finalCommittedSequence,
        isolationConfirmed: true,
        isolationMethod: 'API_FENCED_VERIFIED',
        actorUsername: params.actorUsername,
        reason: params.reason,
        details: { fenceToken, drainedCleanly, pendingOutboxCount },
      });

      return {
        snapshot: this.getSnapshot(),
        drainedCleanly,
        finalCommittedSequence,
        pendingOutboxCount,
      };
    } finally {
      this.isDraining = false;
    }
  }

  async confirmLocalAuthorityAfterUncertainReboot(params: {
    actorUsername: string;
    reason: string;
    attestedHerokuNotInContingency: boolean;
  }): Promise<WriteAuthoritySnapshotDto> {
    if (this.syncConfig.getRole() === 'receiver') {
      throw new BadRequestException(
        'Esta confirmación sólo aplica al servidor local tras un reinicio sin internet.',
      );
    }
    if (!params.attestedHerokuNotInContingency) {
      throw new BadRequestException(
        'Debes confirmar explícitamente que Heroku permanece en consulta y no asumió escrituras de contingencia.',
      );
    }
    const mode = this.getOperationalMode();
    if (mode !== 'uncertain_blocked') {
      throw new ConflictException(
        `El servidor local está en modo "${mode}"; sólo se confirma autoridad directa desde "uncertain_blocked".`,
      );
    }

    const fromGen = this.cachedGeneration;
    this.clearDiskFence();
    this.cachedMode = 'local';
    this.cachedWriteEnabled = true;
    this.cachedActiveOriginId = this.syncConfig.getOriginId();
    this.cachedAuthorizedBy = params.actorUsername;
    this.cachedAuthorizedAt = new Date();
    this.cachedIncidentNotes = params.reason;
    this.initialized = true;

    await this.persistCurrentState();
    await this.recordTransition({
      fromMode: 'uncertain_blocked',
      toMode: 'local',
      fromGeneration: fromGen,
      toGeneration: this.cachedGeneration,
      activeOriginId: this.cachedActiveOriginId,
      priorContiguousSequence: this.cachedPriorContiguousSequence,
      isolationConfirmed: false,
      actorUsername: params.actorUsername,
      reason: params.reason,
    });

    return this.getSnapshot();
  }

  async activateHerokuContingency(params: {
    actorUsername: string;
    incidentReason: string;
    isolationMethod: IsolationConfirmationMethod;
    localFenceToken?: string;
    attestedLocalPoweredOffOrServiceDisabled?: boolean;
    localProbeUrl?: string;
    allowedOperations?: Partial<ContingencyAllowedOperations>;
    contingencyCorrelativoId?: string;
    markTableIdsForReview?: string[];
    markShiftIdsForReview?: string[];
  }): Promise<WriteAuthoritySnapshotDto> {
    if (!this.syncConfig.isContingencyActivationEnabled()) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'CONTINGENCY_FEATURE_DISABLED',
        message:
          'La habilitación de contingencia en Heroku está desactivada (CONTINGENCY_ACTIVATION_ENABLED=false). Debe permanecer desactivada mientras se completan las pruebas y el simulacro.',
      });
    }

    if (this.syncConfig.getRole() !== 'receiver') {
      throw new BadRequestException(
        'La activación de contingencia en la nube sólo puede ejecutarse en el nodo receptor de Heroku.',
      );
    }

    if (this.isCloudPrimary()) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CLOUD_ALREADY_SELLING',
        message: 'La nube ya vende por su cuenta; no hace falta la contingencia.',
      });
    }

    // Verificar que el servidor local no siga respondiendo con escrituras activas si se suministra URL de verificación
    if (params.localProbeUrl) {
      const stillWritable = await this.checkIfLocalUrlStillAcceptsWrites(
        params.localProbeUrl,
      );
      if (stillWritable) {
        throw new ConflictException({
          statusCode: 409,
          code: 'LOCAL_SERVER_STILL_WRITABLE',
          message:
            'El servidor local sigue respondiendo como autoridad de escritura activa. Retira su permiso (fence) antes de activar Heroku.',
        });
      }
    }

    if (params.isolationMethod === 'API_FENCED_VERIFIED') {
      if (!params.localFenceToken || params.localFenceToken.trim().length < 8) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'LOCAL_ISOLATION_NOT_CONFIRMED',
          message:
            'Se requiere el token verificable del aislamiento local (fenceToken). Mientras no se confirme el aislamiento, Heroku permanece en consulta.',
        });
      }
    } else if (params.isolationMethod === 'PHYSICAL_POWER_OFF_ATTESTED') {
      if (params.attestedLocalPoweredOffOrServiceDisabled !== true) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'LOCAL_ISOLATION_NOT_CONFIRMED',
          message:
            'El responsable debe confirmar que el equipo local está físicamente apagado o con su servicio operativo deshabilitado antes de activar Heroku.',
        });
      }
    } else {
      throw new BadRequestException('Método de aislamiento no válido.');
    }

    const latestCheckpoint = await this.prisma.syncOriginCheckpoint.findFirst({
      orderBy: [{ updatedAt: 'desc' }, { generation: 'desc' }],
    });
    const hasPendingGaps =
      Array.isArray(latestCheckpoint?.pendingGaps) &&
      (latestCheckpoint.pendingGaps as unknown[]).length > 0;
    const localSealedCleanly =
      params.isolationMethod === 'API_FENCED_VERIFIED' && !hasPendingGaps;

    const requestedOps: ContingencyAllowedOperations = {
      ...DEFAULT_CONTINGENCY_ALLOWED_OPERATIONS,
      ...(params.allowedOperations ?? {}),
    };

    // Validación estricta de correlativo sin solapamiento antes de permitir facturación en contingencia
    let validatedCorrelativoId: string | null = null;
    if (requestedOps.invoicing) {
      if (!params.contingencyCorrelativoId) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'CONTINGENCY_CORRELATIVO_REQUIRED',
          message:
            'Para habilitar facturación en contingencia debes indicar un correlativo autorizado sin solapamiento (contingencyCorrelativoId).',
        });
      }
      const allCorrelativos = await this.prisma.correlativo.findMany();
      const candidate = allCorrelativos.find(
        (c) => c.id === params.contingencyCorrelativoId,
      );
      if (!candidate) {
        throw new BadRequestException(
          `No existe el correlativo "${params.contingencyCorrelativoId}" en Heroku.`,
        );
      }
      const safety = validateContingencyCorrelativoSafety({
        candidate: candidate as CorrelativoRangeCandidate,
        existingCorrelativos: allCorrelativos as CorrelativoRangeCandidate[],
      });
      if (!safety.valid) {
        throw new ConflictException({
          statusCode: 409,
          code: 'CONTINGENCY_CORRELATIVO_OVERLAP_RISK',
          reasonCode: safety.reasonCode,
          message: safety.message,
        });
      }
      validatedCorrelativoId = candidate.id;
    }

    // Si el aislamiento fue por caída brusca o quedaron huecos pendientes, marcar mesas ocupadas y turno abierto para revisión previa
    const uncertainTables = new Set<string>(
      params.markTableIdsForReview ?? [],
    );
    const uncertainShifts = new Set<string>(
      params.markShiftIdsForReview ?? [],
    );

    if (!localSealedCleanly) {
      const [activeOrdersWithTables, openShifts] = await Promise.all([
        this.prisma.order.findMany({
          where: { status: { notIn: ['PAID', 'CANCELLED'] } },
          select: { linkedTables: { select: { tableId: true } } },
        }),
        this.prisma.shift.findMany({
          where: { status: 'OPEN' },
          select: { id: true },
        }),
      ]);
      for (const ord of activeOrdersWithTables) {
        for (const lt of ord.linkedTables) {
          uncertainTables.add(lt.tableId);
        }
      }
      for (const sh of openShifts) {
        uncertainShifts.add(sh.id);
      }
    }

    const fromMode = this.getOperationalMode();
    const fromGen = this.cachedGeneration;
    const maxKnownGen = Math.max(
      this.cachedGeneration,
      latestCheckpoint?.generation ?? 1,
    );
    const nextGeneration = maxKnownGen + 1;
    const priorContiguous = latestCheckpoint
      ? Number(latestCheckpoint.contiguousSequence)
      : null;

    const now = new Date();
    this.cachedMode = 'contingency';
    this.cachedWriteEnabled = true;
    this.cachedActiveOriginId = this.syncConfig.getOriginId();
    this.cachedGeneration = nextGeneration;
    this.cachedPriorOriginId = latestCheckpoint?.originId ?? 'local-primary';
    this.cachedPriorGeneration = latestCheckpoint?.generation ?? fromGen;
    this.cachedPriorContiguousSequence = priorContiguous;
    this.cachedIsolationConfirmed = true;
    this.cachedIsolationMethod = params.isolationMethod;
    this.cachedAuthorizedBy = params.actorUsername;
    this.cachedAuthorizedAt = now;
    this.cachedIncidentNotes = params.incidentReason;
    this.cachedAllowedOperations = requestedOps;
    this.cachedContingencyCorrelativoId = validatedCorrelativoId;
    this.cachedUncertainTableIds = uncertainTables;
    this.cachedUncertainShiftIds = uncertainShifts;
    this.cachedFenceToken = params.localFenceToken ?? null;
    this.initialized = true;

    await this.persistCurrentState();
    await this.recordTransition({
      fromMode,
      toMode: 'contingency',
      fromGeneration: fromGen,
      toGeneration: nextGeneration,
      activeOriginId: this.cachedActiveOriginId,
      priorContiguousSequence: priorContiguous,
      isolationConfirmed: true,
      isolationMethod: params.isolationMethod,
      actorUsername: params.actorUsername,
      reason: params.incidentReason,
      details: {
        allowedOperations: requestedOps,
        contingencyCorrelativoId: validatedCorrelativoId,
        uncertainTableIds: [...uncertainTables],
        uncertainShiftIds: [...uncertainShifts],
      },
    });

    return this.getSnapshot();
  }

  async clearUncertainEntity(params: {
    entityType: 'MESA' | 'SHIFT';
    entityId: string;
    actorUsername: string;
    reviewNotes: string;
  }): Promise<WriteAuthoritySnapshotDto> {
    if (params.entityType === 'MESA') {
      this.cachedUncertainTableIds.delete(params.entityId);
    } else {
      this.cachedUncertainShiftIds.delete(params.entityId);
    }
    await this.persistCurrentState();
    await this.recordTransition({
      fromMode: this.cachedMode,
      toMode: this.cachedMode,
      fromGeneration: this.cachedGeneration,
      toGeneration: this.cachedGeneration,
      activeOriginId: this.cachedActiveOriginId,
      priorContiguousSequence: this.cachedPriorContiguousSequence,
      isolationConfirmed: this.cachedIsolationConfirmed,
      isolationMethod: this.cachedIsolationMethod ?? undefined,
      actorUsername: params.actorUsername,
      reason: `Revisión completada para ${params.entityType} ${params.entityId}: ${params.reviewNotes}`,
    });
    return this.getSnapshot();
  }

  async returnHerokuToReadOnlyQuery(params: {
    actorUsername: string;
    reason: string;
    drainTimeoutMs?: number;
  }): Promise<{
    snapshot: WriteAuthoritySnapshotDto;
    drainedCleanly: boolean;
    finalContingencySequence: number | null;
  }> {
    if (this.syncConfig.getRole() !== 'receiver') {
      throw new BadRequestException(
        'Este cierre de período de contingencia sólo aplica al nodo de Heroku.',
      );
    }
    if (this.isCloudPrimary()) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CLOUD_ONLY_ACTIVE',
        message:
          'El negocio trabaja solo con la nube. Para volver a vender en local, hazlo desde el servidor local.',
      });
    }

    const fromMode = this.getOperationalMode();
    const fromGen = this.cachedGeneration;
    this.isDraining = true;

    try {
      const drainedCleanly = await this.waitForInFlightWritesToDrain(
        params.drainTimeoutMs ?? 10_000,
      );
      const latestEvent = await this.prisma.syncOutboxEvent.findFirst({
        where: {
          originId: this.syncConfig.getOriginId(),
          generation: fromGen,
        },
        orderBy: { sequenceNumber: 'desc' },
        select: { sequenceNumber: true },
      });
      const finalContingencySequence = latestEvent
        ? Number(latestEvent.sequenceNumber)
        : null;

      this.cachedMode = 'read_only_query';
      this.cachedWriteEnabled = false;
      this.cachedActiveOriginId = null;
      this.cachedAllowedOperations = {
        ...DEFAULT_CONTINGENCY_ALLOWED_OPERATIONS,
      };
      this.cachedUncertainTableIds.clear();
      this.cachedUncertainShiftIds.clear();
      this.cachedAuthorizedBy = params.actorUsername;
      this.cachedAuthorizedAt = new Date();
      this.cachedIncidentNotes = params.reason;
      this.initialized = true;

      await this.persistCurrentState();
      await this.recordTransition({
        fromMode,
        toMode: 'read_only_query',
        fromGeneration: fromGen,
        toGeneration: this.cachedGeneration,
        activeOriginId: null,
        priorContiguousSequence: finalContingencySequence,
        isolationConfirmed: true,
        actorUsername: params.actorUsername,
        reason: params.reason,
        details: { drainedCleanly, finalContingencySequence },
      });

      return {
        snapshot: this.getSnapshot(),
        drainedCleanly,
        finalContingencySequence,
      };
    } finally {
      this.isDraining = false;
    }
  }

  async reopenLocalWriteAuthority(params: {
    actorUsername: string;
    reason: string;
    nextGeneration: number;
    priorOriginId?: string | null;
    priorGeneration?: number | null;
    priorContiguousSequence?: number | null;
    details?: Record<string, unknown>;
  }): Promise<WriteAuthoritySnapshotDto> {
    if (this.syncConfig.getRole() === 'receiver') {
      throw new BadRequestException(
        'La reapertura de autoridad local sólo puede ejecutarse en el servidor primario del negocio.',
      );
    }

    const fromMode = this.getOperationalMode();
    if (fromMode !== 'recovery' && fromMode !== 'fenced_isolated') {
      throw new ConflictException({
        statusCode: 409,
        code: 'INVALID_REOPEN_SOURCE_MODE',
        message: `El servidor local se encuentra en modo "${fromMode}". El corte coordinado de reapertura sólo aplica desde "recovery" o "fenced_isolated".`,
      });
    }

    const fromGen = this.getEffectiveGeneration();
    if (
      !Number.isInteger(params.nextGeneration) ||
      params.nextGeneration <= fromGen
    ) {
      throw new BadRequestException(
        `La nueva generación local (${params.nextGeneration}) debe ser un entero mayor a la generación previa (${fromGen}).`,
      );
    }

    const now = new Date();
    this.clearDiskFence();
    this.cachedMode = 'local';
    this.cachedWriteEnabled = true;
    this.cachedActiveOriginId = this.syncConfig.getOriginId();
    this.cachedGeneration = params.nextGeneration;
    this.cachedPriorOriginId =
      params.priorOriginId ?? this.cachedPriorOriginId ?? 'heroku-cloud';
    this.cachedPriorGeneration =
      params.priorGeneration ?? this.cachedPriorGeneration ?? fromGen;
    this.cachedPriorContiguousSequence =
      params.priorContiguousSequence ?? this.cachedPriorContiguousSequence;
    this.cachedIsolationConfirmed = false;
    this.cachedIsolationMethod = null;
    this.cachedAuthorizedBy = params.actorUsername;
    this.cachedAuthorizedAt = now;
    this.cachedIncidentNotes = params.reason;
    this.cachedUncertainTableIds.clear();
    this.cachedUncertainShiftIds.clear();
    this.cachedFenceToken = null;
    this.cachedFencedAt = null;
    this.initialized = true;

    await this.persistCurrentState();
    await this.recordTransition({
      fromMode,
      toMode: 'local',
      fromGeneration: fromGen,
      toGeneration: params.nextGeneration,
      activeOriginId: this.cachedActiveOriginId,
      priorContiguousSequence: this.cachedPriorContiguousSequence,
      isolationConfirmed: true,
      actorUsername: params.actorUsername,
      reason: params.reason,
      details: params.details,
    });

    return this.getSnapshot();
  }

  getSnapshot(): WriteAuthoritySnapshotDto {
    const diskFence = this.readDiskFence();
    const mode = this.getOperationalMode();
    return {
      nodeOriginId: this.syncConfig.getOriginId(),
      nodeRole: this.syncConfig.getRole(),
      operationalMode: mode,
      writeEnabled:
        mode === 'local'
          ? this.initialized
            ? this.cachedWriteEnabled
            : true
          : mode === 'contingency' || mode === 'cloud_primary'
            ? this.cachedWriteEnabled
            : false,
      isDraining: this.isDraining,
      inFlightWrites: this.inFlightWrites,
      activeOriginId: this.cachedActiveOriginId,
      generation: this.getEffectiveGeneration(),
      priorOriginId: this.cachedPriorOriginId,
      priorGeneration: this.cachedPriorGeneration,
      priorContiguousSequence: this.cachedPriorContiguousSequence,
      isolationConfirmed: this.cachedIsolationConfirmed,
      isolationMethod: this.cachedIsolationMethod,
      authorizedBy: this.cachedAuthorizedBy,
      authorizedAt: this.cachedAuthorizedAt
        ? this.cachedAuthorizedAt.toISOString()
        : null,
      incidentNotes: this.cachedIncidentNotes,
      contingencyFeatureEnabled:
        this.syncConfig.isContingencyActivationEnabled(),
      allowedOperations: { ...this.cachedAllowedOperations },
      contingencyCorrelativoId: this.cachedContingencyCorrelativoId,
      uncertainTableIds: [...this.cachedUncertainTableIds],
      uncertainShiftIds: [...this.cachedUncertainShiftIds],
      fenceToken: this.cachedFenceToken ?? diskFence?.fenceToken ?? null,
      fencedAt: this.cachedFencedAt
        ? this.cachedFencedAt.toISOString()
        : (diskFence?.fencedAt ?? null),
      diskFenceActive: Boolean(diskFence?.locked),
    };
  }

  private async checkIfLocalUrlStillAcceptsWrites(
    probeUrl: string,
  ): Promise<boolean> {
    const token = this.syncConfig.getSharedToken();
    try {
      const normalized = probeUrl.replace(/\/+$/, '');
      const res = await fetch(`${normalized}/sync/authority-probe`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(3500),
        headers: {
          Accept: 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
      if (!res.ok) return false;
      const body = (await res.json()) as { writeEnabled?: boolean };
      return body.writeEnabled === true;
    } catch {
      return false;
    }
  }

  private hydrateFromRow(row: {
    operationalMode: string;
    writeEnabled: boolean;
    activeOriginId: string | null;
    generation: number;
    priorOriginId: string | null;
    priorGeneration: number | null;
    priorContiguousSequence: bigint | null;
    isolationConfirmed: boolean;
    isolationMethod: string | null;
    authorizedBy: string | null;
    authorizedAt: Date | null;
    incidentNotes: string | null;
    allowedOperations: Prisma.JsonValue | null;
    contingencyCorrelativoId: string | null;
    uncertainTableIds: Prisma.JsonValue | null;
    uncertainShiftIds: Prisma.JsonValue | null;
    fenceToken: string | null;
    fencedAt: Date | null;
  }): void {
    this.cachedMode = row.operationalMode as PosOperationalMode;
    this.cachedWriteEnabled = row.writeEnabled;
    this.cachedActiveOriginId = row.activeOriginId;
    this.cachedGeneration = row.generation;
    this.cachedPriorOriginId = row.priorOriginId;
    this.cachedPriorGeneration = row.priorGeneration;
    this.cachedPriorContiguousSequence =
      row.priorContiguousSequence !== null
        ? Number(row.priorContiguousSequence)
        : null;
    this.cachedIsolationConfirmed = row.isolationConfirmed;
    this.cachedIsolationMethod = row.isolationMethod;
    this.cachedAuthorizedBy = row.authorizedBy;
    this.cachedAuthorizedAt = row.authorizedAt;
    this.cachedIncidentNotes = row.incidentNotes;
    this.cachedAllowedOperations = parseAllowedOperations(
      row.allowedOperations,
    );
    this.cachedContingencyCorrelativoId = row.contingencyCorrelativoId;
    this.cachedUncertainTableIds = new Set(
      parseStringArray(row.uncertainTableIds),
    );
    this.cachedUncertainShiftIds = new Set(
      parseStringArray(row.uncertainShiftIds),
    );
    this.cachedFenceToken = row.fenceToken;
    this.cachedFencedAt = row.fencedAt;
  }

  private async persistCurrentState(): Promise<void> {
    if (!this.hasPersistenceSupport()) return;
    const data = {
      nodeOriginId: this.syncConfig.getOriginId(),
      operationalMode: this.cachedMode,
      writeEnabled: this.cachedWriteEnabled,
      activeOriginId: this.cachedActiveOriginId,
      generation: this.cachedGeneration,
      priorOriginId: this.cachedPriorOriginId,
      priorGeneration: this.cachedPriorGeneration,
      priorContiguousSequence:
        this.cachedPriorContiguousSequence !== null
          ? BigInt(this.cachedPriorContiguousSequence)
          : null,
      isolationConfirmed: this.cachedIsolationConfirmed,
      isolationMethod: this.cachedIsolationMethod,
      authorizedBy: this.cachedAuthorizedBy,
      authorizedAt: this.cachedAuthorizedAt,
      incidentNotes: this.cachedIncidentNotes,
      allowedOperations: this
        .cachedAllowedOperations as unknown as Prisma.InputJsonValue,
      contingencyCorrelativoId: this.cachedContingencyCorrelativoId,
      uncertainTableIds: [
        ...this.cachedUncertainTableIds,
      ] as unknown as Prisma.InputJsonValue,
      uncertainShiftIds: [
        ...this.cachedUncertainShiftIds,
      ] as unknown as Prisma.InputJsonValue,
      fenceToken: this.cachedFenceToken,
      fencedAt: this.cachedFencedAt,
    };

    await this.prisma.writeAuthorityState.upsert({
      where: { id: 'singleton' },
      create: { id: 'singleton', ...data },
      update: data,
    });
  }

  private async recordTransition(params: {
    fromMode: string;
    toMode: string;
    fromGeneration: number;
    toGeneration: number;
    activeOriginId: string | null;
    priorContiguousSequence: number | null;
    isolationConfirmed: boolean;
    isolationMethod?: string;
    actorUsername: string;
    reason: string;
    details?: Record<string, unknown>;
  }): Promise<void> {
    const client = this.prisma as unknown as {
      writeAuthorityTransition?: { create?: (args: unknown) => Promise<unknown> };
    };
    if (typeof client.writeAuthorityTransition?.create !== 'function') return;

    await this.prisma.writeAuthorityTransition.create({
      data: {
        fromMode: params.fromMode,
        toMode: params.toMode,
        fromGeneration: params.fromGeneration,
        toGeneration: params.toGeneration,
        activeOriginId: params.activeOriginId,
        priorContiguousSequence:
          params.priorContiguousSequence !== null
            ? BigInt(params.priorContiguousSequence)
            : null,
        isolationConfirmed: params.isolationConfirmed,
        isolationMethod: params.isolationMethod ?? null,
        actorUsername: params.actorUsername,
        reason: params.reason,
        details: params.details
          ? (params.details as Prisma.InputJsonValue)
          : Prisma.JsonNull,
      },
    });
  }
}
