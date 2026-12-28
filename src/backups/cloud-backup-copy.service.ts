import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { readdir, readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { readR2CredentialFile } from '../common/security/r2-credentials';
import { requireSecuritySecret } from '../common/security/security-config';
import { deriveBackupEncryptionKey, encryptBackup } from './backup-encryption';
import { deriveBackupKey, readSignedDump } from './backup-integrity';
import {
  getBackupStorageDir,
  isOwnBackupFilename,
} from './backup-upload.config';
import { CloudBackupStore } from './cloud-backup.store';
import {
  BACKUP_ALERT_NOTIFIER,
  type IBackupAlertNotifier,
} from './interfaces/backup-alert-notifier.interface';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Mantiene fuera del equipo una copia cifrada de cada respaldo. Compara la carpeta local con
 * el cubo y sube lo que falta, así que un corte de internet se recupera en la vuelta siguiente.
 */
@Injectable()
export class CloudBackupCopyService implements OnModuleDestroy {
  private readonly logger = new Logger(CloudBackupCopyService.name);
  private readonly storageDir = getBackupStorageDir();
  private readonly enabled: boolean;
  private readonly store: CloudBackupStore | null = null;
  /** Ya están en la nube, o no llevan la firma de este sistema y no se suben. */
  private readonly settled = new Set<string>();
  private running = false;
  private lastAlertAt = 0;

  constructor(
    private readonly config: ConfigService,
    @Optional()
    @Inject(BACKUP_ALERT_NOTIFIER)
    private readonly notifications?: IBackupAlertNotifier,
  ) {
    const file = config.get<string>('BACKUP_R2_CREDENTIAL_FILE')?.trim();
    this.enabled = Boolean(file) && !process.env.DYNO;
    if (!file || !this.enabled) return;
    this.store = CloudBackupStore.open(readR2CredentialFile(file));
    if (this.store) {
      this.logger.log('Copia cifrada de respaldos en la nube activada.');
    }
  }

  onModuleDestroy() {
    this.store?.close();
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async copyPending(): Promise<void> {
    if (!this.enabled || this.running) return;
    this.running = true;
    try {
      const pending = await this.findPending();
      if (!pending.length) return;
      try {
        await this.upload(pending.map(({ filename }) => filename));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Copia en la nube pendiente: ${reason}`);
        await this.alertIfLate(pending);
      }
    } catch (error) {
      this.logger.error(`No se pudo revisar la copia en la nube: ${error}`);
    } finally {
      this.running = false;
    }
  }

  /** De más reciente a más antiguo: con poca conexión, primero sale el último. */
  private async findPending() {
    const pending: { filename: string; createdAt: number }[] = [];
    for (const filename of await readdir(this.storageDir)) {
      if (!isOwnBackupFilename(filename) || this.settled.has(filename)) {
        continue;
      }
      const { mtimeMs } = await stat(path.join(this.storageDir, filename));
      pending.push({ filename, createdAt: mtimeMs });
    }
    return pending.sort((a, b) => b.createdAt - a.createdAt);
  }

  private async upload(filenames: string[]): Promise<void> {
    if (!this.store) {
      throw new Error('no se pudieron leer las credenciales de Cloudflare R2');
    }
    const secret = requireSecuritySecret(this.config, 'PIN_PEPPER');
    const signatureKey = deriveBackupKey(secret);
    const encryptionKey = deriveBackupEncryptionKey(secret);
    const remote = new Set(
      (await this.store.list()).map(({ filename }) => filename),
    );

    for (const filename of filenames) {
      if (!remote.has(filename)) {
        const content = await readFile(path.join(this.storageDir, filename));
        if (readSignedDump(content, signatureKey)) {
          await this.store.put(
            filename,
            await encryptBackup(content, encryptionKey),
          );
          this.logger.log(`Copia cifrada en la nube: ${filename}`);
        } else {
          this.logger.warn(
            `${filename} no lleva la firma de este sistema y no se copió a la nube.`,
          );
        }
      }
      this.settled.add(filename);
    }
  }

  /** Avisa como máximo una vez al día si un respaldo lleva más de un día sin copia. */
  private async alertIfLate(
    pending: { filename: string; createdAt: number }[],
  ): Promise<void> {
    const now = Date.now();
    const late = pending.filter(
      ({ filename, createdAt }) =>
        !this.settled.has(filename) && now - createdAt > DAY_MS,
    );
    if (!late.length || now - this.lastAlertAt < DAY_MS) return;
    this.lastAlertAt = now;
    await this.notifications?.emitSystemAlert(
      'Respaldos sin copia en la nube',
      `${late.length} respaldo(s) llevan más de un día sin copia fuera del equipo. Revisa la conexión a internet y la llave de Cloudflare R2.`,
    );
  }
}
