import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as credentials from '../common/security/r2-credentials';
import { decryptBackup, deriveBackupEncryptionKey } from './backup-encryption';
import { buildSignatureLine, deriveBackupKey } from './backup-integrity';
import { CloudBackupCopyService } from './cloud-backup-copy.service';
import { CloudBackupStore } from './cloud-backup.store';

const PIN_PEPPER = 'pepper-de-prueba-con-mas-de-32-bytes';
const DAY_MS = 24 * 60 * 60 * 1000;

describe('CloudBackupCopyService', () => {
  let dir: string;
  let cloud: Map<string, Buffer>;
  let store: { list: jest.Mock; put: jest.Mock; close: jest.Mock };
  const notifications = { emitSystemAlert: jest.fn() };
  const previousDir = process.env.BACKUP_STORAGE_DIR;
  const previousDyno = process.env.DYNO;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-copia-nube-'));
    process.env.BACKUP_STORAGE_DIR = dir;
    delete process.env.DYNO;
    cloud = new Map();
    store = {
      list: jest.fn(() =>
        Promise.resolve([...cloud.keys()].map((filename) => ({ filename }))),
      ),
      put: jest.fn((filename: string, content: Buffer) => {
        cloud.set(filename, content);
        return Promise.resolve();
      }),
      close: jest.fn(),
    };
    notifications.emitSystemAlert.mockReset().mockResolvedValue(undefined);
    jest.spyOn(credentials, 'readR2CredentialFile').mockReturnValue({});
    jest.spyOn(CloudBackupStore, 'open').mockReturnValue(store as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
    if (previousDir === undefined) delete process.env.BACKUP_STORAGE_DIR;
    else process.env.BACKUP_STORAGE_DIR = previousDir;
    if (previousDyno === undefined) delete process.env.DYNO;
    else process.env.DYNO = previousDyno;
  });

  function createService(file = 'C:/llave.dpapi') {
    const values: Record<string, string> = {
      PIN_PEPPER,
      BACKUP_R2_CREDENTIAL_FILE: file,
    };
    return new CloudBackupCopyService(
      { get: (name: string) => values[name] } as never,
      notifications,
    );
  }

  function backup(filename: string, ageMs = 0, signed = true) {
    const content = Buffer.from(`-- volcado ${filename}\n`);
    const full = path.join(dir, filename);
    fs.writeFileSync(full, content);
    if (signed) {
      fs.appendFileSync(
        full,
        buildSignatureLine(content, deriveBackupKey(PIN_PEPPER)),
      );
    }
    const date = new Date(Date.now() - ageMs);
    fs.utimesSync(full, date, date);
    return fs.readFileSync(full);
  }

  it('sube cifrado lo que falta, primero lo más reciente, y no repite', async () => {
    backup('backup-auto_1.sql', 2 * DAY_MS);
    const latest = backup('backup-shift-close_2.sql');
    backup('backup-manual_3.sql', DAY_MS);
    cloud.set('backup-manual_3.sql', Buffer.from('ya estaba'));
    const service = createService();
    await service.copyPending();

    expect(store.put.mock.calls.map(([name]) => name as string)).toEqual([
      'backup-shift-close_2.sql',
      'backup-auto_1.sql',
    ]);
    const copy = cloud.get('backup-shift-close_2.sql')!;
    expect(copy.includes('volcado')).toBe(false);
    expect(
      await decryptBackup(copy, deriveBackupEncryptionKey(PIN_PEPPER)),
    ).toEqual(latest);

    await service.copyPending();
    expect(store.list).toHaveBeenCalledTimes(1);
    expect(store.put).toHaveBeenCalledTimes(2);
  });

  it('solo sube respaldos propios, terminados y con firma válida', async () => {
    backup('backup-auto_1.sql', 0, false);
    backup('safety-snapshot_1.sql');
    backup('backup-imported_1.sql');
    backup('backup-auto_2.sql.partial');
    backup('notas.sql');
    await createService().copyPending();
    expect(store.put).not.toHaveBeenCalled();
  });

  it('reintenta tras un corte y avisa una vez si pasa más de un día', async () => {
    backup('backup-auto_1.sql', DAY_MS + 60_000);
    store.list.mockRejectedValueOnce(new Error('sin internet'));
    store.put.mockRejectedValueOnce(new Error('sin internet'));
    const service = createService();
    await service.copyPending();
    await service.copyPending();
    expect(notifications.emitSystemAlert).toHaveBeenCalledTimes(1);
    await service.copyPending();
    expect([...cloud.keys()]).toEqual(['backup-auto_1.sql']);
  });

  it('no avisa por un corte breve', async () => {
    backup('backup-auto_1.sql');
    store.list.mockRejectedValue(new Error('sin internet'));
    await createService().copyPending();
    expect(notifications.emitSystemAlert).not.toHaveBeenCalled();
  });

  it('avisa si la llave no se puede leer', async () => {
    jest.spyOn(CloudBackupStore, 'open').mockReturnValue(null);
    backup('backup-auto_1.sql', 2 * DAY_MS);
    await createService().copyPending();
    expect(notifications.emitSystemAlert).toHaveBeenCalledTimes(1);
  });

  it('no hace nada sin configurar ni en Heroku', async () => {
    backup('backup-auto_1.sql');
    await createService('').copyPending();
    process.env.DYNO = 'web.1';
    await createService().copyPending();
    expect(store.list).not.toHaveBeenCalled();
    expect(credentials.readR2CredentialFile).not.toHaveBeenCalled();
  });

  it('no inicia otra vuelta mientras la anterior sigue subiendo', async () => {
    backup('backup-auto_1.sql');
    const service = createService();
    await Promise.all([service.copyPending(), service.copyPending()]);
    expect(store.list).toHaveBeenCalledTimes(1);
  });
});

describe('CloudBackupStore.open', () => {
  it('rechaza credenciales incompletas o con una cuenta mal escrita', () => {
    const valid = {
      R2_ACCOUNT_ID: 'a'.repeat(32),
      R2_BUCKET_NAME: 'respaldos',
      R2_ACCESS_KEY_ID: 'id',
      R2_SECRET_ACCESS_KEY: 'clave',
    };
    const store = CloudBackupStore.open(valid);
    expect(store).toBeInstanceOf(CloudBackupStore);
    store?.close();
    expect(CloudBackupStore.open({})).toBeNull();
    expect(
      CloudBackupStore.open({ ...valid, R2_ACCOUNT_ID: 'otro.sitio/' }),
    ).toBeNull();
    expect(
      CloudBackupStore.open({ ...valid, R2_SECRET_ACCESS_KEY: '' }),
    ).toBeNull();
  });
});
