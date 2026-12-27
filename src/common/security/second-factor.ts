import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_MS = 30_000;
const RECOVERY_CODES = 8;
const ISSUER = 'Pizza To Go';

function encodeBase32(bytes: Buffer): string {
  let bits = '';
  for (const byte of bytes) bits += byte.toString(2).padStart(8, '0');
  return (bits.match(/.{5}/g) ?? [])
    .map((group) => BASE32_ALPHABET[parseInt(group, 2)])
    .join('');
}

function decodeBase32(text: string): Buffer {
  const bits = [...text]
    .map((char) => BASE32_ALPHABET.indexOf(char).toString(2).padStart(5, '0'))
    .join('');
  return Buffer.from(
    (bits.match(/.{8}/g) ?? []).map((group) => parseInt(group, 2)),
  );
}

/** Clave que comparten el servidor y la aplicación del teléfono. */
export function generateSecondFactorSecret(): string {
  return encodeBase32(randomBytes(20));
}

export function buildSecondFactorUri(secret: string, username: string): string {
  const label = `${encodeURIComponent(ISSUER)}:${encodeURIComponent(username)}`;
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(ISSUER)}`;
}

/** Código TOTP de 6 dígitos (RFC 6238, SHA-1, 30 segundos). */
export function secondFactorCodeAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', decodeBase32(secret))
    .update(counter)
    .digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const value = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return value.toString().padStart(6, '0');
}

/**
 * Período al que pertenece el código, o `null` si no corresponde. Acepta el anterior y el
 * siguiente por si el reloj del teléfono está algo desajustado.
 */
export function findSecondFactorStep(
  secret: string,
  code: string,
  now = Date.now(),
): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const current = Math.floor(now / STEP_MS);
  for (const step of [current, current - 1, current + 1]) {
    const expected = Buffer.from(secondFactorCodeAt(secret, step));
    if (timingSafeEqual(expected, Buffer.from(code))) return step;
  }
  return null;
}

/** Depende de PIN_PEPPER: una copia de la base no basta para generar códigos. */
export function deriveSecondFactorKey(pepper: string): Buffer {
  return Buffer.from(hkdfSync('sha256', pepper, '', 'second-factor:v1', 32));
}

export function sealSecondFactorSecret(
  secret: string,
  userId: string,
  key: Buffer,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(userId));
  const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return ['v1', iv, cipher.getAuthTag(), data]
    .map((part) =>
      typeof part === 'string' ? part : part.toString('base64url'),
    )
    .join('.');
}

/** Lanza un error si el valor fue alterado, es de otra cuenta o se cifró con otra clave. */
export function openSecondFactorSecret(
  sealed: string,
  userId: string,
  key: Buffer,
): string {
  const [version, iv, tag, data] = sealed.split('.');
  if (version !== 'v1' || !iv || !tag || !data) {
    throw new Error('Segundo código con formato desconocido.');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(iv, 'base64url'),
    { authTagLength: 16 },
  );
  decipher.setAAD(Buffer.from(userId));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(data, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

/** Códigos de un solo uso para entrar si se pierde el teléfono. */
export function generateRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODES }, () => {
    const code = encodeBase32(randomBytes(10));
    return `${code.slice(0, 5)}-${code.slice(5, 10)}`;
  });
}

export function hashRecoveryCode(code: string, key: Buffer): string {
  const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return createHmac('sha256', key).update(normalized).digest('base64url');
}
