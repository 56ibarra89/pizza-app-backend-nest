import { randomBytes } from 'node:crypto';
import {
  decryptBackup,
  deriveBackupEncryptionKey,
  encryptBackup,
} from './backup-encryption';
import { deriveBackupKey } from './backup-integrity';

const SECRET = 'pepper-de-prueba-con-mas-de-32-bytes';
const key = deriveBackupEncryptionKey(SECRET);
const dump = Buffer.from(
  'INSERT INTO "Customer" VALUES (\'Ana\');\n'.repeat(50),
);

describe('backup-encryption', () => {
  it('recupera el contenido exacto y no deja datos legibles', async () => {
    const encrypted = await encryptBackup(dump, key);
    expect(encrypted.includes('Customer')).toBe(false);
    expect(await decryptBackup(encrypted, key)).toEqual(dump);
  });

  it('cifra distinto cada vez y usa una clave distinta de la firma', async () => {
    const [first, second] = await Promise.all([
      encryptBackup(dump, key),
      encryptBackup(dump, key),
    ]);
    expect(first.equals(second)).toBe(false);
    expect(key.equals(deriveBackupKey(SECRET))).toBe(false);
  });

  it('rechaza otra clave, un archivo ajeno, cortado o con un solo byte cambiado', async () => {
    const encrypted = await encryptBackup(dump, key);
    const other = deriveBackupEncryptionKey(`${SECRET}-otro`);
    expect(await decryptBackup(encrypted, other)).toBeNull();
    expect(await decryptBackup(dump, key)).toBeNull();
    expect(await decryptBackup(Buffer.alloc(0), key)).toBeNull();
    expect(await decryptBackup(encrypted.subarray(0, -1), key)).toBeNull();
    for (const position of [0, 12, 30, encrypted.length - 1]) {
      const altered = Buffer.from(encrypted);
      altered[position] ^= 1;
      expect(await decryptBackup(altered, key)).toBeNull();
    }
  });

  it('acepta contenido que no se comprime', async () => {
    const random = randomBytes(200_000);
    expect(await decryptBackup(await encryptBackup(random, key), key)).toEqual(
      random,
    );
  });
});
