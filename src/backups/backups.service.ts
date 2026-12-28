import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { OnEvent } from '@nestjs/event-emitter';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'util';
import { AppConfigService } from '../app-config/services/app-config.service';
import {
  BackupConfigDto,
  UpdateBackupConfigDto,
} from './dto/backup-config.dto';
import { BackupItemDto, BackupType } from './dto/backup-item.dto';
import {
  BackupExecutionResult,
  BackupStatusDto,
} from './dto/backup-status.dto';
import { RestoreBackupResponseDto } from './dto/restore-backup.dto';
import {
  CLOUD_BACKUP_PROVIDER,
  type ICloudBackupProvider,
} from './interfaces/cloud-backup-provider.interface';
import {
  BACKUP_ALERT_NOTIFIER,
  type IBackupAlertNotifier,
} from './interfaces/backup-alert-notifier.interface';
import { SystemLogsService } from '../system-logs/services/system-logs.service';
import { ProductPhotoRepository } from '../products/interfaces/product-photo.repository';
import { WriteAuthorityService } from '../sync/services/write-authority.service';
import {
  findDumpVersionMismatch,
  getBackupStorageDir,
  isCompleteSqlDump,
  isOwnBackupFilename,
  isSqlBackupFilename,
  MAX_BACKUP_UPLOAD_BYTES,
  MAX_BACKUP_UPLOAD_MB,
} from './backup-upload.config';
import { getBusinessDateParts } from '../common/time/business-time.util';
import { requireSecuritySecret } from '../common/security/security-config';
import {
  buildRestrictedScript,
  buildSignatureLine,
  deriveBackupKey,
  readSignedDump,
} from './backup-integrity';

const execFileAsync = promisify(execFile);
const CONFIG_KEY = 'backup_config';
const STATUS_CONFIG_KEY = 'backup_runtime_status';
const ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const CRITICAL_MIN_FREE_BYTES = 32 * 1024 * 1024;

interface DiskSpaceSnapshot {
  availableDiskBytes: number | null;
  availableDiskMb: number | null;
  totalDiskBytes: number | null;
  totalDiskMb: number | null;
}

interface StoredBackupRuntimeStatus extends DiskSpaceSnapshot {
  consecutiveFailures: number;
  lastAttemptAt: string | null;
  lastResult: BackupExecutionResult | null;
  lastBackupFilename: string | null;
  lastBackupType: BackupType | null;
  lastSizeBytes: number | null;
  lastSizeMb: number | null;
  lastError: string | null;
  lastLowDiskAlertAt?: string | null;
  lastFailureAlertAt?: string | null;
}

@Injectable()
export class BackupsService implements OnModuleInit {
  private static readonly REQUIRED_CORE_TABLES = [
    'User',
    'Order',
    'OrderItem',
    'Payment',
    'Shift',
    'Product',
    'Category',
    'Correlativo',
    'AppConfig',
  ] as const;

  private readonly logger = new Logger(BackupsService.name);
  private readonly storageDir = getBackupStorageDir();
  private lastCronExecutionKey: string | null = null;
  private lastDiskMonitorHourKey: string | null = null;
  private isRestoreInProgress = false;
  private backupGenerationQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly configService: ConfigService,
    private readonly appConfigService: AppConfigService,
    @Inject(CLOUD_BACKUP_PROVIDER)
    private readonly cloudProvider: ICloudBackupProvider,
    private readonly systemLogs: SystemLogsService,
    private readonly authority: WriteAuthorityService,
    private readonly photos: ProductPhotoRepository,
    @Optional()
    @Inject(BACKUP_ALERT_NOTIFIER)
    private readonly notifications?: IBackupAlertNotifier,
  ) {}

  onModuleInit() {
    this.ensureStorageDir();
    const pgDump = this.resolveBinaryPath('pg_dump');
    const psql = this.resolveBinaryPath('psql');
    this.logger.log(`Directorio de respaldos listo: ${this.storageDir}`);
    this.logger.log(`Binario pg_dump detectado: ${pgDump || 'No encontrado'}`);
    this.logger.log(`Binario psql detectado: ${psql || 'No encontrado'}`);
  }

  /**
   * Asegura la existencia de la carpeta de almacenamiento de respaldos.
   */
  private ensureStorageDir(): void {
    if (!fs.existsSync(this.storageDir)) {
      fs.mkdirSync(this.storageDir, { recursive: true });
    }
  }

  /**
   * Resuelve la ruta ejecutable de binarios de PostgreSQL (pg_dump o psql).
   * Compatible con Windows, Linux y configuraciones por variables de entorno.
   */
  resolveBinaryPath(binaryName: 'pg_dump' | 'psql'): string {
    const envPath =
      binaryName === 'pg_dump'
        ? process.env.PG_DUMP_PATH
        : process.env.PSQL_PATH;
    if (envPath && fs.existsSync(envPath)) {
      return envPath;
    }

    const isWindows = process.platform === 'win32';
    const binaryExt = isWindows ? `${binaryName}.exe` : binaryName;

    if (isWindows) {
      // Rutas estándar de PostgreSQL en Windows
      const commonDirs = [
        'C:\\Program Files\\PostgreSQL\\18\\bin',
        'C:\\Program Files\\PostgreSQL\\17\\bin',
        'C:\\Program Files\\PostgreSQL\\16\\bin',
        'C:\\Program Files\\PostgreSQL\\15\\bin',
        'C:\\Program Files\\PostgreSQL\\14\\bin',
        'C:\\Program Files (x86)\\PostgreSQL\\18\\bin',
        'C:\\Program Files (x86)\\PostgreSQL\\17\\bin',
        'C:\\Program Files (x86)\\PostgreSQL\\16\\bin',
      ];

      for (const dir of commonDirs) {
        const fullPath = path.join(dir, binaryExt);
        if (fs.existsSync(fullPath)) {
          return fullPath;
        }
      }

      // Búsqueda dinámica en carpetas de Program Files
      try {
        const basePath = 'C:\\Program Files\\PostgreSQL';
        if (fs.existsSync(basePath)) {
          const subdirs = fs.readdirSync(basePath);
          for (const sub of subdirs) {
            const candidate = path.join(basePath, sub, 'bin', binaryExt);
            if (fs.existsSync(candidate)) {
              return candidate;
            }
          }
        }
      } catch (err) {
        this.logger.warn(`Error escaneando directorios de PostgreSQL: ${err}`);
      }
    }

    // Fallback: invocar por nombre directamente si está en PATH
    return binaryExt;
  }

  /**
   * Extrae los parámetros de conexión parseando DATABASE_URL.
   */
  private getDatabaseCredentials() {
    const rawUrl =
      this.configService.get<string>('DATABASE_URL') ||
      process.env.DATABASE_URL;

    let parsed: URL;
    try {
      parsed = new URL(rawUrl ?? '');
    } catch {
      // Sin valores de reemplazo: una clave conocida en el código no protege nada.
      throw new Error('DATABASE_URL falta o no es válida.');
    }
    return {
      host: parsed.hostname || 'localhost',
      port: parsed.port || '5432',
      username: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      database: parsed.pathname.replace(/^\//, '') || 'pizza_app',
    };
  }

  private getSignatureKey(): Buffer {
    return deriveBackupKey(
      requireSecuritySecret(this.configService, 'PIN_PEPPER'),
    );
  }

  private getDefaultMinFreeDiskMb(): number {
    const parsed = Number.parseInt(
      process.env.BACKUP_MIN_FREE_DISK_MB || '2048',
      10,
    );
    return Number.isInteger(parsed) && parsed >= 128 ? parsed : 2048;
  }

  private getDefaultFailureAlertThreshold(): number {
    const parsed = Number.parseInt(
      process.env.BACKUP_FAILURE_ALERT_THRESHOLD || '2',
      10,
    );
    return Number.isInteger(parsed) && parsed >= 1 && parsed <= 20 ? parsed : 2;
  }

  async inspectDiskSpace(): Promise<DiskSpaceSnapshot> {
    this.ensureStorageDir();
    const statfsFn = (
      fs.promises as unknown as {
        statfs?: (target: string) => Promise<{
          bavail: number | bigint;
          blocks: number | bigint;
          bsize: number | bigint;
        }>;
      }
    )?.statfs;
    if (typeof statfsFn !== 'function') {
      return {
        availableDiskBytes: null,
        availableDiskMb: null,
        totalDiskBytes: null,
        totalDiskMb: null,
      };
    }

    try {
      const stats = await statfsFn(this.storageDir);
      const bsize = Number(stats.bsize);
      const availableDiskBytes = Math.max(0, Number(stats.bavail) * bsize);
      const totalDiskBytes = Math.max(0, Number(stats.blocks) * bsize);
      return {
        availableDiskBytes,
        availableDiskMb: parseFloat(
          (availableDiskBytes / (1024 * 1024)).toFixed(2),
        ),
        totalDiskBytes,
        totalDiskMb: parseFloat((totalDiskBytes / (1024 * 1024)).toFixed(2)),
      };
    } catch (err) {
      this.logger.warn(
        `No se pudo consultar espacio disponible en ${this.storageDir}: ${err}`,
      );
      return {
        availableDiskBytes: null,
        availableDiskMb: null,
        totalDiskBytes: null,
        totalDiskMb: null,
      };
    }
  }

  /**
   * Obtiene la configuración actual de respaldos desde AppConfig.
   */
  async getConfig(): Promise<BackupConfigDto> {
    const stored = await this.appConfigService.getByIdOrDefault(CONFIG_KEY);
    const data = (stored?.data as Partial<BackupConfigDto>) || {};
    const defaultMinFreeMb = this.getDefaultMinFreeDiskMb();
    const defaultFailureThreshold = this.getDefaultFailureAlertThreshold();

    return {
      enabled: typeof data.enabled === 'boolean' ? data.enabled : true,
      hour: typeof data.hour === 'number' ? data.hour : 3,
      minute: typeof data.minute === 'number' ? data.minute : 0,
      backupOnShiftClose:
        typeof data.backupOnShiftClose === 'boolean'
          ? data.backupOnShiftClose
          : true,
      retentionDays:
        typeof data.retentionDays === 'number' ? data.retentionDays : 30,
      minFreeDiskMb:
        typeof data.minFreeDiskMb === 'number' && data.minFreeDiskMb >= 128
          ? data.minFreeDiskMb
          : defaultMinFreeMb,
      failureAlertThreshold:
        typeof data.failureAlertThreshold === 'number' &&
        data.failureAlertThreshold >= 1
          ? data.failureAlertThreshold
          : defaultFailureThreshold,
    };
  }

  /**
   * Actualiza y persiste la configuración de respaldos.
   */
  async updateConfig(dto: UpdateBackupConfigDto): Promise<BackupConfigDto> {
    const current = await this.getConfig();
    const updated: BackupConfigDto = {
      enabled: dto.enabled !== undefined ? dto.enabled : current.enabled,
      hour: dto.hour !== undefined ? dto.hour : current.hour,
      minute: dto.minute !== undefined ? dto.minute : current.minute,
      backupOnShiftClose:
        dto.backupOnShiftClose !== undefined
          ? dto.backupOnShiftClose
          : current.backupOnShiftClose,
      retentionDays:
        dto.retentionDays !== undefined
          ? dto.retentionDays
          : current.retentionDays,
      minFreeDiskMb:
        dto.minFreeDiskMb !== undefined
          ? dto.minFreeDiskMb
          : current.minFreeDiskMb,
      failureAlertThreshold:
        dto.failureAlertThreshold !== undefined
          ? dto.failureAlertThreshold
          : current.failureAlertThreshold,
    };

    await this.appConfigService.upsert(CONFIG_KEY, { data: updated });
    this.logger.log('Configuración de respaldos actualizada correctamente');
    return updated;
  }

  async getStatus(): Promise<BackupStatusDto> {
    const [config, stored, liveDisk] = await Promise.all([
      this.getConfig(),
      this.appConfigService.getByIdOrDefault(STATUS_CONFIG_KEY),
      this.inspectDiskSpace(),
    ]);
    const data = (stored?.data as Partial<StoredBackupRuntimeStatus>) || {};
    const externalDestinationConfigured =
      typeof this.cloudProvider?.isConfigured === 'function'
        ? this.cloudProvider.isConfigured()
        : false;

    const availableDiskBytes =
      liveDisk.availableDiskBytes ?? data.availableDiskBytes ?? null;
    const availableDiskMb =
      liveDisk.availableDiskMb ?? data.availableDiskMb ?? null;
    const totalDiskBytes =
      liveDisk.totalDiskBytes ?? data.totalDiskBytes ?? null;
    const totalDiskMb = liveDisk.totalDiskMb ?? data.totalDiskMb ?? null;
    const consecutiveFailures =
      typeof data.consecutiveFailures === 'number'
        ? data.consecutiveFailures
        : 0;

    return {
      externalDestinationConfigured,
      singleDiskRisk: !externalDestinationConfigured,
      availableDiskBytes,
      availableDiskMb,
      totalDiskBytes,
      totalDiskMb,
      minFreeDiskMb: config.minFreeDiskMb,
      lowDiskAlert:
        availableDiskMb !== null && availableDiskMb < config.minFreeDiskMb,
      failureAlertThreshold: config.failureAlertThreshold,
      consecutiveFailures,
      repeatedFailureAlert:
        consecutiveFailures >= config.failureAlertThreshold,
      lastAttemptAt: data.lastAttemptAt ?? null,
      lastResult: data.lastResult ?? null,
      lastBackupFilename: data.lastBackupFilename ?? null,
      lastBackupType: data.lastBackupType ?? null,
      lastSizeBytes:
        typeof data.lastSizeBytes === 'number' ? data.lastSizeBytes : null,
      lastSizeMb: typeof data.lastSizeMb === 'number' ? data.lastSizeMb : null,
      lastError: data.lastError ?? null,
    };
  }

  private isCooldownElapsed(lastIso?: string | null, nowMs = Date.now()): boolean {
    if (!lastIso) return true;
    const parsed = Date.parse(lastIso);
    if (!Number.isFinite(parsed)) return true;
    return nowMs - parsed >= ALERT_COOLDOWN_MS;
  }

  private async evaluateAndEmitDiskAlert(
    disk: DiskSpaceSnapshot,
    minFreeDiskMb: number,
    previousAlertAt?: string | null,
    now = new Date(),
  ): Promise<string | null> {
    if (disk.availableDiskMb === null || disk.availableDiskMb >= minFreeDiskMb) {
      return previousAlertAt ?? null;
    }
    if (!this.isCooldownElapsed(previousAlertAt, now.getTime())) {
      return previousAlertAt ?? null;
    }

    const alertIso = now.toISOString();
    const message = `El directorio de respaldos tiene ${disk.availableDiskMb} MB disponibles (umbral mínimo configurado: ${minFreeDiskMb} MB). Libera espacio o conecta un segundo disco independiente.`;
    this.logger.warn(message);

    try {
      await this.systemLogs.createProcess({
        process: 'BACKUP_DISK_MONITOR',
        action: 'BACKUPS_LOW_DISK_ALERT',
        module: 'backups',
        operation: 'ALERT',
        entity: 'backup-storage',
        after: {
          availableDiskMb: disk.availableDiskMb,
          minFreeDiskMb,
        },
      });
    } catch (logErr) {
      this.logger.warn(`No se pudo registrar log de disco bajo: ${logErr}`);
    }

    try {
      await this.notifications?.emitSystemAlert(
        'Espacio bajo en servidor de respaldos',
        message,
      );
    } catch (notifErr) {
      this.logger.warn(
        `No se pudo emitir notificación de disco bajo: ${notifErr}`,
      );
    }

    return alertIso;
  }

  private async recordBackupOutcome(params: {
    result: BackupExecutionResult;
    timestamp: Date;
    type: BackupType;
    filename?: string;
    sizeBytes?: number;
    sizeMb?: number;
    error?: string;
    disk: DiskSpaceSnapshot;
  }): Promise<void> {
    try {
      const [config, stored] = await Promise.all([
        this.getConfig(),
        this.appConfigService.getByIdOrDefault(STATUS_CONFIG_KEY),
      ]);
      const prev = (stored?.data as Partial<StoredBackupRuntimeStatus>) || {};
      const consecutiveFailures =
        params.result === 'SUCCESS'
          ? 0
          : (typeof prev.consecutiveFailures === 'number'
              ? prev.consecutiveFailures
              : 0) + 1;

      const lastLowDiskAlertAt = await this.evaluateAndEmitDiskAlert(
        params.disk,
        config.minFreeDiskMb,
        prev.lastLowDiskAlertAt,
        params.timestamp,
      );

      let lastFailureAlertAt = prev.lastFailureAlertAt ?? null;
      if (
        params.result === 'FAILED' &&
        consecutiveFailures >= config.failureAlertThreshold &&
        this.isCooldownElapsed(lastFailureAlertAt, params.timestamp.getTime())
      ) {
        lastFailureAlertAt = params.timestamp.toISOString();
        const alertMsg = `El respaldo de PostgreSQL ha fallado ${consecutiveFailures} veces consecutivas (último tipo: ${params.type}). Motivo: ${params.error ?? 'Error desconocido'}.`;
        this.logger.error(alertMsg);

        try {
          await this.systemLogs.createProcess({
            process: 'BACKUP_ALERT_MONITOR',
            action: 'BACKUPS_REPEATED_FAILURE_ALERT',
            module: 'backups',
            operation: 'ALERT',
            entity: 'backup',
            after: {
              consecutiveFailures,
              failureAlertThreshold: config.failureAlertThreshold,
              lastError: params.error,
              availableDiskMb: params.disk.availableDiskMb,
            },
          });
        } catch (logErr) {
          this.logger.warn(
            `No se pudo registrar alerta de fallos repetidos: ${logErr}`,
          );
        }

        try {
          await this.notifications?.emitSystemAlert(
            'Fallos repetidos en respaldos locales',
            alertMsg,
          );
        } catch (notifErr) {
          this.logger.warn(
            `No se pudo emitir notificación de fallos repetidos: ${notifErr}`,
          );
        }
      }

      const nextStatus: StoredBackupRuntimeStatus = {
        consecutiveFailures,
        lastAttemptAt: params.timestamp.toISOString(),
        lastResult: params.result,
        lastBackupFilename:
          params.filename ?? prev.lastBackupFilename ?? null,
        lastBackupType: params.type,
        lastSizeBytes:
          params.sizeBytes !== undefined
            ? params.sizeBytes
            : (prev.lastSizeBytes ?? null),
        lastSizeMb:
          params.sizeMb !== undefined
            ? params.sizeMb
            : (prev.lastSizeMb ?? null),
        lastError: params.result === 'SUCCESS' ? null : (params.error ?? null),
        availableDiskBytes: params.disk.availableDiskBytes,
        availableDiskMb: params.disk.availableDiskMb,
        totalDiskBytes: params.disk.totalDiskBytes,
        totalDiskMb: params.disk.totalDiskMb,
        lastLowDiskAlertAt,
        lastFailureAlertAt,
      };

      if (typeof this.appConfigService?.upsert === 'function') {
        await this.appConfigService.upsert(STATUS_CONFIG_KEY, {
          data: nextStatus,
        });
      }
    } catch (statusErr) {
      this.logger.warn(
        `No se pudo persistir el estado operativo del respaldo: ${statusErr}`,
      );
    }
  }

  /**
   * Genera un nuevo archivo de respaldo PostgreSQL con el tipo especificado.
   */
  generateBackup(type: BackupType = 'MANUAL'): Promise<BackupItemDto> {
    return this.enqueueBackupGeneration(() => this.executeGenerateBackup(type));
  }

  private enqueueBackupGeneration<T>(task: () => Promise<T>): Promise<T> {
    const next = this.backupGenerationQueue.then(task, task);
    this.backupGenerationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async executeGenerateBackup(
    type: BackupType = 'MANUAL',
  ): Promise<BackupItemDto> {
    if (this.isRestoreInProgress && type !== 'SAFETY_SNAPSHOT') {
      throw new ConflictException(
        'No se puede generar un respaldo mientras una restauración está en curso',
      );
    }
    this.ensureStorageDir();
    const creds = this.getDatabaseCredentials();
    const pgDumpPath = this.resolveBinaryPath('pg_dump');

    const now = new Date();
    const milliseconds = String(now.getMilliseconds()).padStart(3, '0');
    const timestamp = `${now
      .toISOString()
      .replace(/T/, '_')
      .replace(/:/g, '-')
      .replace(/\..+/, '')}-${milliseconds}`;

    let prefix = 'backup-manual';
    if (type === 'AUTOMATIC') prefix = 'backup-auto';
    if (type === 'SHIFT_CLOSE') prefix = 'backup-shift-close';
    if (type === 'SAFETY_SNAPSHOT') prefix = 'safety-snapshot';

    const filename = `${prefix}_${timestamp}.sql`;
    const destinationPath = path.join(this.storageDir, filename);
    // El nombre definitivo solo existe cuando el volcado terminó y se comprobó.
    const partialPath = `${destinationPath}.partial`;

    const args = [
      '-h',
      creds.host,
      '-p',
      creds.port,
      '-U',
      creds.username,
      '-d',
      creds.database,
      '--schema=public',
      '--clean',
      '--if-exists',
      '--no-owner',
      '--no-privileges',
      '-f',
      partialPath,
    ];

    try {
      const preDisk = await this.inspectDiskSpace();
      if (
        preDisk.availableDiskBytes !== null &&
        preDisk.availableDiskBytes < CRITICAL_MIN_FREE_BYTES
      ) {
        throw new Error(
          `Espacio libre crítico insuficiente (${preDisk.availableDiskMb} MB disponibles; se requieren al menos 32 MB libres para escribir el volcado).`,
        );
      }

      this.logger.log(`Generando respaldo [${type}]: ${filename}...`);
      await execFileAsync(pgDumpPath, args, {
        env: {
          ...process.env,
          PGPASSWORD: creds.password,
        },
        maxBuffer: 16 * 1024 * 1024,
      });

      if (!(await isCompleteSqlDump(partialPath))) {
        throw new Error('El volcado quedó incompleto y se descartó');
      }
      const mismatch = await findDumpVersionMismatch(partialPath);
      if (mismatch) {
        const { server, tool } = mismatch;
        const message = `La copia se descartó: pg_dump ${tool} no es compatible con PostgreSQL ${server} y podría no restaurarse. Instala las herramientas cliente de la versión ${server} y define PG_DUMP_PATH y PSQL_PATH.`;
        await this.notifications
          ?.emitSystemAlert('Respaldo con versión incompatible', message)
          .catch((err) =>
            this.logger.warn(`No se pudo emitir el aviso de versión: ${err}`),
          );
        throw new Error(message);
      }
      await fs.promises.appendFile(
        partialPath,
        buildSignatureLine(
          await fs.promises.readFile(partialPath),
          this.getSignatureKey(),
        ),
      );
      fs.renameSync(partialPath, destinationPath);

      const stat = fs.statSync(destinationPath);
      const sizeBytes = stat.size;
      const sizeMb = parseFloat((sizeBytes / (1024 * 1024)).toFixed(2));

      this.logger.log(
        `Respaldo generado con éxito: ${filename} (${sizeMb} MB)`,
      );

      // Despacho a proveedor externo duradero
      let externalSynced = false;
      try {
        const isExternalConfigured =
          typeof this.cloudProvider.isConfigured === 'function'
            ? this.cloudProvider.isConfigured()
            : true;
        if (isExternalConfigured) {
          const uploadResult = await this.cloudProvider.upload(
            destinationPath,
            filename,
          );
          externalSynced = uploadResult?.success === true;
          if (uploadResult && uploadResult.success === false) {
            this.logger.warn(
              `Respaldo guardado sólo localmente (${filename}): ${uploadResult.error ?? 'Proveedor externo rechazó la carga'}`,
            );
          }
        }
      } catch (cloudErr) {
        this.logger.warn(
          `Advertencia al sincronizar con proveedor de nube: ${cloudErr}`,
        );
      }

      await this.warnAboutPhotosWithoutData(filename);

      // Aplicar política de retención para depurar copias viejas
      await this.cleanExpiredBackups().catch((err) => {
        this.logger.error(`Error al aplicar política de retención: ${err}`);
      });

      const postDisk = await this.inspectDiskSpace();
      await this.recordBackupOutcome({
        result: 'SUCCESS',
        timestamp: now,
        type,
        filename,
        sizeBytes,
        sizeMb,
        disk: postDisk,
      });

      return {
        filename,
        sizeBytes,
        sizeMb,
        createdAt: now,
        type,
        location: externalSynced ? 'SYNCED' : 'LOCAL',
      };
    } catch (err: any) {
      const errorMessage = err?.message || 'Error en pg_dump';
      this.logger.error(`Fallo al ejecutar pg_dump: ${errorMessage}`);
      if (fs.existsSync(partialPath)) {
        try {
          fs.unlinkSync(partialPath);
        } catch {
          // ignore
        }
      }
      const failDisk = await this.inspectDiskSpace();
      await this.recordBackupOutcome({
        result: 'FAILED',
        timestamp: now,
        type,
        error: String(errorMessage),
        disk: failDisk,
      });
      await this.systemLogs
        .createProcess({
          process: 'BACKUP_ENGINE',
          action: 'BACKUPS_GENERATE_FAILED',
          module: 'backups',
          operation: 'GENERATE',
          entity: 'backup',
          entityId: filename,
          metadata: {
            type,
            error: String(errorMessage),
            availableDiskMb: failDisk.availableDiskMb,
          },
        })
        .catch(() => undefined);

      throw new InternalServerErrorException(
        `Error al generar el respaldo de la base de datos: ${errorMessage}`,
      );
    }
  }

  /** Una copia es parcial si la base referencia fotos cuya imagen no contiene. */
  private async warnAboutPhotosWithoutData(filename: string): Promise<void> {
    try {
      const missing = await this.photos.countWithoutData();
      if (!missing) return;
      const message = `El respaldo ${filename} no incluye la imagen de ${missing} foto(s) del catálogo. Impórtalas con scripts/import-product-photos.mjs o vuelve a subirlas.`;
      this.logger.warn(message);
      await this.notifications?.emitSystemAlert(
        'Respaldo sin todas las fotos',
        message,
      );
    } catch (err) {
      this.logger.warn(`No se pudo comprobar las fotos del respaldo: ${err}`);
    }
  }

  /** Solo el servidor local con escritura activa genera copias por su cuenta. */
  private hasLocalAuthority(): boolean {
    const state = this.authority.getSnapshot();
    return (
      !process.env.DYNO &&
      state.nodeRole !== 'receiver' &&
      state.operationalMode === 'local' &&
      state.writeEnabled
    );
  }

  /**
   * Lista todos los archivos de respaldo almacenados localmente con sus metadatos.
   */
  async listBackups(): Promise<BackupItemDto[]> {
    this.ensureStorageDir();
    const files = fs.readdirSync(this.storageDir);
    let externalSizes = new Map<string, number>();
    try {
      if (
        typeof this.cloudProvider?.isConfigured === 'function' &&
        this.cloudProvider.isConfigured() &&
        typeof this.cloudProvider.list === 'function'
      ) {
        const externalItems = await this.cloudProvider.list();
        externalSizes = new Map(
          externalItems.map((item) => [item.filename, item.sizeBytes]),
        );
      }
    } catch {
      // Si el segundo destino no responde temporalmente, seguimos listando los archivos locales
    }

    const backupList: BackupItemDto[] = [];

    for (const filename of files) {
      if (!filename.endsWith('.sql')) continue;

      const fullPath = path.join(this.storageDir, filename);
      try {
        const stat = fs.statSync(fullPath);
        const sizeBytes = stat.size;
        const sizeMb = parseFloat((sizeBytes / (1024 * 1024)).toFixed(2));

        let type: BackupType = 'MANUAL';
        if (filename.startsWith('backup-auto')) type = 'AUTOMATIC';
        else if (filename.startsWith('backup-shift-close'))
          type = 'SHIFT_CLOSE';
        else if (filename.startsWith('safety-snapshot'))
          type = 'SAFETY_SNAPSHOT';

        backupList.push({
          filename,
          sizeBytes,
          sizeMb,
          createdAt: stat.mtime,
          type,
          location:
            externalSizes.get(filename) === sizeBytes ? 'SYNCED' : 'LOCAL',
        });
      } catch (err) {
        this.logger.warn(`No se pudo leer metadatos de ${filename}: ${err}`);
      }
    }

    // Ordenar de más reciente a más antiguo
    return backupList.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  }

  /**
   * Obtiene la ruta física segura de un archivo de respaldo.
   */
  getBackupFilePath(filename: string): string {
    if (!isSqlBackupFilename(filename)) {
      throw new BadRequestException('Nombre de archivo de respaldo inválido');
    }

    const sanitized = filename.trim();
    const resolvedStorageDir = path.resolve(this.storageDir);
    const fullPath = path.resolve(resolvedStorageDir, sanitized);
    if (!fullPath.startsWith(`${resolvedStorageDir}${path.sep}`)) {
      throw new BadRequestException('Ruta de archivo de respaldo inválida');
    }

    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      throw new NotFoundException(
        `El archivo de respaldo ${filename} no existe`,
      );
    }
    return fullPath;
  }

  /**
   * Elimina un archivo de respaldo del almacenamiento local.
   */
  async deleteBackup(filename: string): Promise<void> {
    const filePath = this.getBackupFilePath(filename);
    try {
      fs.unlinkSync(filePath);
      this.logger.log(`Archivo de respaldo eliminado: ${filename}`);
      try {
        await this.cloudProvider.delete(filename);
      } catch {
        // ignore
      }
    } catch (err: any) {
      this.logger.error(
        `Error al eliminar archivo ${filename}: ${err?.message}`,
      );
      throw new InternalServerErrorException(
        `No se pudo eliminar el archivo de respaldo: ${err?.message}`,
      );
    }
  }

  /**
   * Restaura la base de datos con un archivo dado (existente o temporal subido).
   * Genera de forma obligatoria y previa un Snapshot de Seguridad preventivo.
   */
  async restoreBackup(options: {
    filename?: string;
    tempFilePath?: string;
  }): Promise<RestoreBackupResponseDto> {
    if (this.isRestoreInProgress) {
      throw new ConflictException(
        'Ya existe una restauración de base de datos en curso',
      );
    }

    this.isRestoreInProgress = true;
    try {
      let sourcePath: string;
      let sourceName: string;

      if (options.tempFilePath) {
        sourcePath = options.tempFilePath;
        sourceName = path.basename(options.tempFilePath);
      } else if (options.filename) {
        sourcePath = this.getBackupFilePath(options.filename);
        sourceName = path.basename(options.filename);
      } else {
        throw new BadRequestException(
          'Debes indicar un archivo para restaurar',
        );
      }

      if (!fs.existsSync(sourcePath)) {
        throw new NotFoundException(
          'El archivo de respaldo a restaurar no existe',
        );
      }

      const sourceStat = await fs.promises.stat(sourcePath);
      if (sourceStat.size === 0) {
        throw new BadRequestException('El archivo de respaldo está vacío');
      }
      if (sourceStat.size > MAX_BACKUP_UPLOAD_BYTES) {
        throw new BadRequestException(
          `El respaldo supera el límite de ${MAX_BACKUP_UPLOAD_MB} MB`,
        );
      }

      if (!(await isCompleteSqlDump(sourcePath))) {
        throw new BadRequestException(
          'El respaldo está incompleto: falta la marca final de pg_dump',
        );
      }

      // Se restaura exactamente lo comprobado aquí, aunque el archivo cambie después.
      const dump = readSignedDump(
        await fs.promises.readFile(sourcePath),
        this.getSignatureKey(),
      );
      if (!dump) {
        throw new BadRequestException(
          'Este respaldo no lleva la firma de este sistema o fue modificado, así que no se restauró. Si es una copia tuya, consulta docs/SEGURIDAD_LOCAL.md.',
        );
      }

      // 1. Crear Snapshot de Seguridad preventivo obligatorio
      this.logger.warn(
        `Iniciando proceso de restauración desde [${sourceName}]. Generando snapshot preventivo...`,
      );
      const safetySnapshot = await this.generateBackup('SAFETY_SNAPSHOT');
      this.logger.log(
        `Snapshot de seguridad preventivo creado: ${safetySnapshot.filename}`,
      );

      // 2. Ejecutar restauración atómica con psql deteniendo ante cualquier error
      // e incluyendo la validación de las tablas esenciales dentro de la misma transacción.
      const creds = this.getDatabaseCredentials();
      const psqlPath = this.resolveBinaryPath('psql');
      const transactionalScriptPath =
        await this.createTransactionalRestoreScript(dump);

      const args = [
        '-X',
        '-h',
        creds.host,
        '-p',
        creds.port,
        '-U',
        creds.username,
        '-d',
        creds.database,
        '-q',
        '-v',
        'ON_ERROR_STOP=1',
        '--single-transaction',
        '-f',
        transactionalScriptPath,
      ];

      const execEnv = {
        ...process.env,
        PGPASSWORD: creds.password,
        PGOPTIONS: [process.env.PGOPTIONS, '-c lock_timeout=30000']
          .filter(Boolean)
          .join(' '),
      };

      try {
        const restoreResult = await execFileAsync(psqlPath, args, {
          env: execEnv,
          maxBuffer: 64 * 1024 * 1024,
        });
        const stderrText = restoreResult?.stderr ?? '';
        if (/(^|\n)\s*(psql:.*:\s*)?(ERROR|FATAL):/i.test(stderrText)) {
          throw new Error(stderrText.trim());
        }

        await this.verifyRestoredDatabaseIntegrity(psqlPath, creds, execEnv);

        this.logger.log(
          `Base de datos restaurada exitosamente desde ${sourceName}`,
        );

        // Si provino de un archivo subido temporalmente, conservarlo en el almacenamiento local
        if (options.tempFilePath) {
          const importedNow = new Date();
          const importedMs = String(importedNow.getMilliseconds()).padStart(
            3,
            '0',
          );
          const storedImportedName = `backup-imported_${importedNow.toISOString().replace(/:/g, '-').replace(/\..+/, '')}-${importedMs}.sql`;
          const storedImportedPath = path.join(
            this.storageDir,
            storedImportedName,
          );
          try {
            fs.copyFileSync(sourcePath, storedImportedPath);
          } catch {
            // ignore
          }
        }

        return {
          success: true,
          safetySnapshot: safetySnapshot.filename,
          restoredFrom: sourceName,
          message:
            'Base de datos restaurada correctamente. Se generó un snapshot de seguridad preventivo antes de aplicar los cambios.',
        };
      } catch (err: any) {
        this.logger.error(
          `Fallo crítico al restaurar con psql: ${err?.message || err}`,
        );
        throw new InternalServerErrorException(
          `Error al restaurar la base de datos: ${err?.message || 'Error ejecutando psql'}. Tu estado previo quedó respaldado en: ${safetySnapshot.filename}`,
        );
      } finally {
        if (fs.existsSync(transactionalScriptPath)) {
          try {
            fs.unlinkSync(transactionalScriptPath);
          } catch {
            // ignore temp file cleanup errors
          }
        }
      }
    } finally {
      this.isRestoreInProgress = false;
    }
  }

  private async createTransactionalRestoreScript(
    dump: Buffer,
  ): Promise<string> {
    const tableListSql = BackupsService.REQUIRED_CORE_TABLES.map(
      (tableName) => `'${tableName}'`,
    ).join(', ');
    const expectedCount = BackupsService.REQUIRED_CORE_TABLES.length;
    const verificationBlock = [
      '',
      '-- Verificación transaccional obligatoria antes de confirmar (COMMIT)',
      'DO $$',
      'DECLARE',
      '  core_table_count integer;',
      'BEGIN',
      `  SELECT COUNT(*)::int INTO core_table_count FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN (${tableListSql});`,
      `  IF core_table_count < ${expectedCount} THEN`,
      `    RAISE EXCEPTION 'La verificación transaccional de restauración falló: se esperaban ${expectedCount} tablas esenciales y se encontraron %', core_table_count;`,
      '  END IF;',
      'END $$;',
      '',
    ].join('\n');

    const tempScriptPath = path.join(
      os.tmpdir(),
      `pizza-restore-tx-${randomUUID()}.sql`,
    );
    await fs.promises.writeFile(
      tempScriptPath,
      Buffer.concat([
        buildRestrictedScript(dump),
        Buffer.from(verificationBlock, 'utf8'),
      ]),
      { flag: 'wx', mode: 0o600 },
    );
    return tempScriptPath;
  }

  private async verifyRestoredDatabaseIntegrity(
    psqlPath: string,
    creds: {
      host: string;
      port: string;
      username: string;
      password: string;
      database: string;
    },
    env: NodeJS.ProcessEnv,
  ): Promise<void> {
    const tableListSql = BackupsService.REQUIRED_CORE_TABLES.map(
      (tableName) => `'${tableName}'`,
    ).join(', ');
    const verificationQuery = `SELECT COUNT(*)::int FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN (${tableListSql});`;

    const result = await execFileAsync(
      psqlPath,
      [
        '-h',
        creds.host,
        '-p',
        creds.port,
        '-U',
        creds.username,
        '-d',
        creds.database,
        '-v',
        'ON_ERROR_STOP=1',
        '-t',
        '-A',
        '-c',
        verificationQuery,
      ],
      { env, maxBuffer: 16 * 1024 * 1024 },
    );

    const rawCount = (result?.stdout ?? '').trim();
    const parsedCount = Number.parseInt(rawCount, 10);
    if (
      !Number.isFinite(parsedCount) ||
      parsedCount < BackupsService.REQUIRED_CORE_TABLES.length
    ) {
      throw new Error(
        `La verificación posterior a la restauración falló: se esperaban ${BackupsService.REQUIRED_CORE_TABLES.length} tablas esenciales y se encontraron ${Number.isFinite(parsedCount) ? parsedCount : 0}`,
      );
    }
  }

  /**
   * Depuración de respaldos antiguos según los días de retención configurados.
   */
  async cleanExpiredBackups(): Promise<number> {
    const config = await this.getConfig();
    const retentionDays = config.retentionDays || 30;
    const now = Date.now();
    const cutoffTime = now - retentionDays * 24 * 60 * 60 * 1000;

    let deletedCount = 0;
    const files = fs.readdirSync(this.storageDir);

    for (const file of files) {
      // Un .partial solo queda si el proceso se cortó durante un volcado.
      const isLeftover = file.endsWith('.sql.partial');
      const isExpirable =
        file.endsWith('.sql') && !file.startsWith('safety-snapshot');
      if (!isLeftover && !isExpirable) continue;
      const fullPath = path.join(this.storageDir, file);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoffTime) {
          fs.unlinkSync(fullPath);
          deletedCount++;
          this.logger.log(
            `Depurado respaldo vencido por política de retención (${retentionDays} días): ${file}`,
          );
        }
      } catch (err) {
        this.logger.warn(`No se pudo verificar retención para ${file}: ${err}`);
      }
    }

    // El segundo destino guarda los mismos días. Allí puede haber archivos ajenos.
    for (const { filename, updatedAt } of await this.cloudProvider.list()) {
      if (!isOwnBackupFilename(filename) || updatedAt.getTime() >= cutoffTime) {
        continue;
      }
      if (await this.cloudProvider.delete(filename)) {
        this.logger.log(`Depurada la réplica vencida: ${filename}`);
      }
    }

    return deletedCount;
  }

  /**
   * Tarea programada: evalúa cada minuto si corresponde ejecutar el respaldo nocturno.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async handleScheduledCron() {
    if (!this.hasLocalAuthority()) return;
    try {
      const config = await this.getConfig();
      const now = new Date();
      const businessParts = getBusinessDateParts(now);
      const currentHour = businessParts.hour;
      const currentMinute = businessParts.minute;

      // Monitoreo horario proactivo de espacio libre en disco
      const hourMonitorKey = `${businessParts.ymd}_${currentHour}`;
      if (currentMinute === 0 && this.lastDiskMonitorHourKey !== hourMonitorKey) {
        this.lastDiskMonitorHourKey = hourMonitorKey;
        const disk = await this.inspectDiskSpace();
        if (disk.availableDiskMb !== null && disk.availableDiskMb < config.minFreeDiskMb) {
          const stored = await this.appConfigService.getByIdOrDefault(STATUS_CONFIG_KEY);
          const prev = (stored?.data as Partial<StoredBackupRuntimeStatus>) || {};
          const updatedAlertAt = await this.evaluateAndEmitDiskAlert(
            disk,
            config.minFreeDiskMb,
            prev.lastLowDiskAlertAt,
            now,
          );
          if (
            updatedAlertAt !== (prev.lastLowDiskAlertAt ?? null) &&
            typeof this.appConfigService?.upsert === 'function'
          ) {
            await this.appConfigService.upsert(STATUS_CONFIG_KEY, {
              data: {
                ...prev,
                ...disk,
                lastLowDiskAlertAt: updatedAlertAt,
              },
            });
          }
        }
      }

      if (!config.enabled) return;

      if (currentHour === config.hour && currentMinute === config.minute) {
        const dateKey = `${businessParts.ymd}_${currentHour}:${currentMinute}`;
        if (this.lastCronExecutionKey === dateKey) {
          return; // Ya ejecutado en este minuto
        }
        this.lastCronExecutionKey = dateKey;

        this.logger.log(
          `Disparando respaldo programado diario (${config.hour}:${String(config.minute).padStart(2, '0')})...`,
        );
        const backup = await this.generateBackup('AUTOMATIC');
        await this.systemLogs.createProcess({
          process: 'BACKUP_SCHEDULER',
          action: 'BACKUPS_GENERATE',
          module: 'backups',
          operation: 'GENERATE',
          entity: 'backup',
          entityId: backup.filename,
          after: backup,
        });
      }
    } catch (err) {
      this.logger.error(`Error en verificación de cron de respaldos: ${err}`);
    }
  }

  /**
   * Hook desacoplado de evento: Respaldo automático al cierre de caja.
   */
  @OnEvent('shift.closed')
  async handleShiftClosedEvent(payload: {
    shiftId: string;
    closeType?: string;
  }) {
    if (!this.hasLocalAuthority()) return;
    try {
      const config = await this.getConfig();
      if (!config.backupOnShiftClose) return;

      this.logger.log(
        `Turno cerrado detectado (ID: ${payload.shiftId}, Tipo: ${payload.closeType || 'Desconocido'}). Disparando respaldo automático...`,
      );
      const backup = await this.generateBackup('SHIFT_CLOSE');
      await this.systemLogs.createProcess({
        process: 'SHIFT_CLOSE_BACKUP_HANDLER',
        action: 'BACKUPS_GENERATE_AFTER_SHIFT_CLOSE',
        module: 'backups',
        operation: 'GENERATE',
        entity: 'backup',
        entityId: backup.filename,
        after: backup,
        metadata: payload,
      });
    } catch (err) {
      this.logger.error(
        `Error al generar respaldo automático por cierre de caja: ${err}`,
      );
    }
  }
}
