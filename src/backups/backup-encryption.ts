import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { MAX_BACKUP_UPLOAD_BYTES } from './backup-upload.config';

const MAGIC = Buffer.from('PTGCOPIA1\n', 'latin1');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + IV_BYTES + TAG_BYTES;

/**
 * Sale de PIN_PEPPER, que ya hace falta para restaurar: así hay un solo secreto que guardar
 * fuera del equipo. Es una clave distinta de la que firma los respaldos.
 */
export function deriveBackupEncryptionKey(secret: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', secret, '', 'backup-encryption:v1', 32),
  );
}

/** Marca, IV, etiqueta y volcado comprimido y cifrado con AES-256-GCM. */
export async function encryptBackup(
  content: Buffer,
  key: Buffer,
): Promise<Buffer> {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(MAGIC);
  const body = Buffer.concat([
    cipher.update(await promisify(gzip)(content)),
    cipher.final(),
  ]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

/** Devuelve `null` si no es una copia cifrada, se alteró o la clave es otra. */
export async function decryptBackup(
  file: Buffer,
  key: Buffer,
): Promise<Buffer | null> {
  if (
    file.length <= HEADER_BYTES ||
    !file.subarray(0, MAGIC.length).equals(MAGIC)
  ) {
    return null;
  }
  const ivEnd = MAGIC.length + IV_BYTES;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      file.subarray(MAGIC.length, ivEnd),
      { authTagLength: TAG_BYTES },
    )
      .setAAD(MAGIC)
      .setAuthTag(file.subarray(ivEnd, HEADER_BYTES));
    const compressed = Buffer.concat([
      decipher.update(file.subarray(HEADER_BYTES)),
      decipher.final(),
    ]);
    return await promisify(gunzip)(compressed, {
      maxOutputLength: MAX_BACKUP_UPLOAD_BYTES,
    });
  } catch {
    return null;
  }
}
