import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { requireSecuritySecret } from '../../common/security/security-config';
import type {
  AssumeCloudPrimaryDto,
  CloudReleaseDto,
} from '../dto/cloud-connection.dto';

/**
 * `LOCAL_ONLY` conserva enlace y clave para poder volver a conectar sin escribirlos otra vez.
 * En `CLOUD_ONLY` vende la nube y este servidor queda bloqueado.
 */
export type CloudConnectionMode =
  | 'LOCAL_AND_CLOUD'
  | 'LOCAL_ONLY'
  | 'CLOUD_ONLY';

const CONNECTION_MODES: CloudConnectionMode[] = [
  'LOCAL_AND_CLOUD',
  'LOCAL_ONLY',
  'CLOUD_ONLY',
];

/** Se pidió a la nube que venda y todavía no lo ha confirmado. */
export interface ToCloudTransfer {
  direction: 'TO_CLOUD';
  request: AssumeCloudPrimaryDto;
  /** El responsable volvió a vender en local sin poder avisar a la nube. */
  cancelled: boolean;
}

/** Copia completa de la nube hacia este servidor, y cierre de la venta en ella. */
export interface ToLocalTransfer {
  direction: 'TO_LOCAL';
  copyId: string;
  /** Última secuencia recorrida de la cola de la nube. */
  cursor: number;
  pendingCount: number;
  /** Datos que este servidor no aceptó en la vuelta actual. */
  rejectedCount: number;
  /** Resultado de la última vuelta completa. Vacío mientras no haya terminado ninguna. */
  completed: { rejectedCount: number } | null;
  /** Quién pidió terminar. Desde aquí el cambio se completa aunque se corte la conexión. */
  finishRequestedBy: string | null;
  /** La nube ya dejó de vender y éste es el final exacto de sus cambios. */
  released: CloudReleaseDto | null;
}

export type CloudTransfer = ToCloudTransfer | ToLocalTransfer;

export interface CloudFullSendState {
  startedAt: string;
  /** Vacío mientras se preparan los datos: si el servidor se reinicia, la preparación empieza de nuevo. */
  queuedAt: string | null;
  fromSequence: number;
  throughSequence: number | null;
}

export interface CloudConnection {
  mode: CloudConnectionMode;
  url: string | null;
  token: string | null;
  updatedAt: string;
  updatedBy: string;
  /** Los eventos hasta esta secuencia pertenecen a otra nube y no forman parte de esta. */
  afterSequence: number;
  /** Punto sin huecos que esta nube ya tenía cuando se conectó. */
  baseSequence: number;
  fullSend: CloudFullSendState | null;
  transfer?: CloudTransfer | null;
}

interface StoredCloudConnection extends Omit<CloudConnection, 'token'> {
  version: 1;
  encryptedToken: string | null;
}

/**
 * Conexión con la nube configurada desde el programa. Vive en un archivo de este equipo y no en
 * la base: así no viaja a la nube ni a los respaldos, y restaurar una copia no la cambia.
 */
@Injectable()
export class CloudConnectionStore {
  private readonly logger = new Logger(CloudConnectionStore.name);
  private cached: CloudConnection | null = null;
  private loaded = false;
  private unreadable = false;

  constructor(private readonly config: ConfigService) {}

  get(): CloudConnection | null {
    this.load();
    return this.cached;
  }

  /** El archivo existe pero no puede usarse: no se debe asumir que la nube no está configurada. */
  isUnreadable(): boolean {
    this.load();
    return this.unreadable;
  }

  save(connection: CloudConnection): void {
    const filePath = this.getFilePath();
    const { token, ...fields } = connection;
    const stored: StoredCloudConnection = {
      version: 1,
      ...fields,
      encryptedToken: token ? this.encrypt(token) : null,
    };
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(stored, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tempPath, filePath);
    } finally {
      fs.rmSync(tempPath, { force: true });
    }
    this.cached = { ...connection };
    this.loaded = true;
    this.unreadable = false;
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    const filePath = this.getFilePath();
    if (!fs.existsSync(filePath)) return;
    try {
      const stored = JSON.parse(
        fs.readFileSync(filePath, 'utf8'),
      ) as StoredCloudConnection;
      if (stored.version !== 1 || !CONNECTION_MODES.includes(stored.mode)) {
        throw new Error('formato no reconocido');
      }
      const { version: _version, encryptedToken, ...fields } = stored;
      this.cached = {
        ...fields,
        token: encryptedToken ? this.decrypt(encryptedToken) : null,
      };
    } catch {
      // El detalle no se registra: podría incluir parte del contenido protegido.
      this.unreadable = true;
      this.logger.error(
        'No se pudo leer la conexión con la nube guardada en este servidor.',
      );
    }
  }

  private getFilePath(): string {
    const configured = this.config
      .get<string>('SYNC_CLOUD_CONNECTION_FILE')
      ?.trim();
    return path.resolve(configured || '.pos-cloud-connection.json');
  }

  private deriveKey(): Buffer {
    return Buffer.from(
      hkdfSync(
        'sha256',
        requireSecuritySecret(this.config, 'PIN_PEPPER'),
        '',
        'sync-cloud-connection:v1',
        32,
      ),
    );
  }

  private encrypt(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.deriveKey(), iv);
    const content = Buffer.concat([
      cipher.update(value, 'utf8'),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), content]).toString('base64');
  }

  private decrypt(value: string): string {
    const raw = Buffer.from(value, 'base64');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.deriveKey(),
      raw.subarray(0, 12),
    );
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([
      decipher.update(raw.subarray(28)),
      decipher.final(),
    ]).toString('utf8');
  }
}
