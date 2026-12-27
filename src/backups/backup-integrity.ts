import {
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const SIGNATURE_LINE = /(?:^|\n)-- Pizza To Go firma v1: ([0-9a-f]{64})\r?\n?$/;
const SIGNATURE_WINDOW_BYTES = 256;
const HEAD_WINDOW_BYTES = 4096;
const TAIL_WINDOW_BYTES = 1024;

/** La firma depende de PIN_PEPPER, que no viaja dentro de los respaldos. */
export function deriveBackupKey(secret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, '', 'backup-signature:v1', 32));
}

function sign(content: Uint8Array, key: Buffer): Buffer {
  return createHmac('sha256', key).update(content).digest();
}

/** Línea que se agrega al final del volcado. Para SQL es un comentario. */
export function buildSignatureLine(content: Uint8Array, key: Buffer): string {
  return `-- Pizza To Go firma v1: ${sign(content, key).toString('hex')}\n`;
}

/**
 * Devuelve el volcado sin la firma, o `null` si no la tiene o no corresponde: el archivo
 * no lo creó este sistema o alguien lo cambió después.
 */
export function readSignedDump(file: Buffer, key: Buffer): Buffer | null {
  const windowStart = Math.max(0, file.length - SIGNATURE_WINDOW_BYTES);
  const tail = file.toString('latin1', windowStart);
  const match = SIGNATURE_LINE.exec(tail);
  if (!match) return null;
  const lineStart = match.index + (match[0].startsWith('\n') ? 1 : 0);
  const content = file.subarray(0, windowStart + lineStart);
  const expected = sign(content, key);
  return timingSafeEqual(expected, Buffer.from(match[1], 'hex'))
    ? content
    : null;
}

/**
 * psql ejecuta órdenes del sistema (`\!`, `\copy … program`) si aparecen en el archivo.
 * `\restrict` las rechaza todas. Se usa una clave nueva en cada restauración y se quita la
 * que trae pg_dump, porque psql no admite dos.
 */
export function buildRestrictedScript(dump: Buffer): Buffer {
  const headEnd = Math.min(dump.length, HEAD_WINDOW_BYTES);
  const head = dump
    .toString('latin1', 0, headEnd)
    .replace(
      /^((?:[ \t]*(?:--[^\n]*)?\r?\n)*)\\restrict [A-Za-z0-9]+[ \t]*\r?\n/,
      '$1',
    );
  const rest = dump.subarray(headEnd);
  const tailStart = Math.max(0, rest.length - TAIL_WINDOW_BYTES);
  const dropUnrestrict = (text: string) =>
    text.replace(
      /(^|\n)\\unrestrict [A-Za-z0-9]+[ \t]*((?:\r?\n[ \t]*(?:--[^\n]*)?)*)$/,
      '$1$2',
    );
  const body = rest.length
    ? [
        Buffer.from(head, 'latin1'),
        rest.subarray(0, tailStart),
        Buffer.from(
          dropUnrestrict(rest.toString('latin1', tailStart)),
          'latin1',
        ),
      ]
    : [Buffer.from(dropUnrestrict(head), 'latin1')];
  return Buffer.concat([
    Buffer.from(`\\restrict ${randomBytes(32).toString('hex')}\n`),
    ...body,
    Buffer.from('\n'),
  ]);
}
