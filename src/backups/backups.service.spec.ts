import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
} from '@nestjs/common';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BackupsService } from './backups.service';
import { LocalFirstCloudBackupProvider } from './interfaces/cloud-backup-provider.interface';
import {
  buildSignatureLine,
  deriveBackupKey,
  readSignedDump,
} from './backup-integrity';

jest.mock('child_process', () => ({
  ...jest.requireActual<typeof childProcess>('child_process'),
  execFile: jest.fn(),
}));

const DUMP_END = '\n--\n-- PostgreSQL database dump complete\n--\n';
const PIN_PEPPER = 'clave-de-prueba-con-mas-de-32-caracteres';
const backupKey = deriveBackupKey(PIN_PEPPER);
const signed = (sql: string) =>
  sql + buildSignatureLine(Buffer.from(sql), backupKey);
const localAuthority = {
  nodeRole: 'sender',
  operationalMode: 'local',
  writeEnabled: true,
};

describe('BackupsService restore safeguards (H03)', () => {
  const execFileMock = childProcess.execFile as unknown as jest.Mock;
  let tempDir: string;
  let validSqlFile: string;
  let emptySqlFile: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pizza-backup-test-'));
    validSqlFile = path.join(tempDir, 'restore-source.sql');
    emptySqlFile = path.join(tempDir, 'empty.sql');
    fs.writeFileSync(
      validSqlFile,
      signed(`-- PostgreSQL database dump\nSELECT 1;\n${DUMP_END}`),
    );
    fs.writeFileSync(emptySqlFile, '');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    execFileMock.mockReset();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  function createService(
    stubHelpers = true,
    { state = localAuthority, missingPhotos = 0, notifications = undefined as unknown } = {},
  ) {
    const configService = {
      get: jest
        .fn()
        .mockImplementation((name: string) =>
          name === 'PIN_PEPPER'
            ? PIN_PEPPER
            : 'postgresql://postgres:secret@localhost:5432/pizza_app',
        ),
    };
    const appConfigService = {
      getByIdOrDefault: jest.fn().mockResolvedValue({ data: {} }),
    };
    const cloudProvider = {
      list: jest.fn().mockResolvedValue([]),
      upload: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    const systemLogs = {
      createProcess: jest.fn().mockResolvedValue(undefined),
    };

    const service = new BackupsService(
      configService as never,
      appConfigService as never,
      cloudProvider as never,
      systemLogs as never,
      { getSnapshot: () => state } as never,
      { countWithoutData: async () => missingPhotos } as never,
      notifications as never,
    );

    if (stubHelpers) {
      jest.spyOn(service, 'generateBackup').mockResolvedValue({
        filename: 'safety-snapshot_2026-11-04_09-00-00.sql',
        sizeBytes: 1024,
        sizeMb: 0.01,
        createdAt: new Date('2026-11-04T15:00:00.000Z'),
        type: 'SAFETY_SNAPSHOT',
        location: 'LOCAL',
      });
      jest
        .spyOn(service, 'getBackupFilePath')
        .mockImplementation((name) =>
          name === 'empty.sql' ? emptySqlFile : validSqlFile,
        );
    }

    return service;
  }

  it('invokes psql with ON_ERROR_STOP=1 and --single-transaction and verifies core tables', async () => {
    const service = createService();
    const calls: Array<{ file: string; args: string[] }> = [];

    execFileMock.mockImplementation(
      (
        file: string,
        args: string[],
        _options: unknown,
        callback: (
          err: Error | null,
          result: { stdout: string; stderr: string },
        ) => void,
      ) => {
        calls.push({ file, args });
        if (args.includes('-f')) {
          callback(null, { stdout: 'BEGIN\nCOMMIT\n', stderr: '' });
          return;
        }
        callback(null, { stdout: '9\n', stderr: '' });
      },
    );

    const response = await service.restoreBackup({
      filename: 'restore-source.sql',
    });

    expect(response.success).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0].args).toEqual(
      expect.arrayContaining(['-v', 'ON_ERROR_STOP=1', '--single-transaction']),
    );
    expect(calls[1].args).toEqual(
      expect.arrayContaining(['-v', 'ON_ERROR_STOP=1', '-t', '-A', '-c']),
    );
  });

  it('fails the restore when post-restore integrity verification reports missing core tables', async () => {
    const service = createService();

    execFileMock.mockImplementation(
      (
        _file: string,
        args: string[],
        _options: unknown,
        callback: (
          err: Error | null,
          result: { stdout: string; stderr: string },
        ) => void,
      ) => {
        if (args.includes('-f')) {
          callback(null, { stdout: 'DROP TABLE\n', stderr: '' });
          return;
        }
        callback(null, { stdout: '4\n', stderr: '' });
      },
    );

    await expect(
      service.restoreBackup({ filename: 'restore-source.sql' }),
    ).rejects.toThrow(InternalServerErrorException);
  });

  it('fails the restore when psql reports an ERROR in stderr even with exit code 0', async () => {
    const service = createService();

    execFileMock.mockImplementation(
      (
        _file: string,
        _args: string[],
        _options: unknown,
        callback: (
          err: Error | null,
          result: { stdout: string; stderr: string },
        ) => void,
      ) => {
        callback(null, {
          stdout: '',
          stderr: 'psql:restore-source.sql:42: ERROR: relation does not exist',
        });
      },
    );

    await expect(
      service.restoreBackup({ filename: 'restore-source.sql' }),
    ).rejects.toThrow(InternalServerErrorException);
  });

  it('rejects empty history backup files before running psql', async () => {
    const service = createService();

    await expect(
      service.restoreBackup({ filename: 'empty.sql' }),
    ).rejects.toThrow(BadRequestException);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('prevents concurrent restore operations', async () => {
    const service = createService();
    let releaseRestore!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });

    execFileMock.mockImplementation(
      (
        _file: string,
        args: string[],
        _options: unknown,
        callback: (
          err: Error | null,
          result: { stdout: string; stderr: string },
        ) => void,
      ) => {
        if (args.includes('-f')) {
          void gate.then(() => callback(null, { stdout: 'OK', stderr: '' }));
          return;
        }
        callback(null, { stdout: '9\n', stderr: '' });
      },
    );

    const firstRestore = service.restoreBackup({
      filename: 'restore-source.sql',
    });

    await expect(
      service.restoreBackup({ filename: 'restore-source.sql' }),
    ).rejects.toThrow(ConflictException);

    releaseRestore();
    await expect(firstRestore).resolves.toMatchObject({ success: true });
  });

  it('rechaza path traversal o extensiones inválidas en getBackupFilePath', () => {
    const service = createService(false);

    expect(() => service.getBackupFilePath('../escape.sql')).toThrow(
      BadRequestException,
    );
    expect(() => service.getBackupFilePath('nested/file.sql')).toThrow(
      BadRequestException,
    );
    expect(() => service.getBackupFilePath('notes.txt')).toThrow(
      BadRequestException,
    );
  });

  it('serializa llamadas concurrentes a generateBackup para evitar colisiones', async () => {
    const service = createService(false);
    Object.assign(service as unknown as { storageDir: string }, {
      storageDir: tempDir,
    });
    jest.spyOn(service, 'resolveBinaryPath').mockReturnValue('pg_dump');
    jest.spyOn(service, 'cleanExpiredBackups').mockResolvedValue(0);
    let activeCount = 0;
    let maxConcurrent = 0;

    execFileMock.mockImplementation(
      (
        _file: string,
        args: string[],
        _options: unknown,
        callback: (
          err: Error | null,
          result?: { stdout: string; stderr: string },
        ) => void,
      ) => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        const destPath = args[args.length - 1];
        fs.writeFileSync(destPath, DUMP_END);
        setTimeout(() => {
          activeCount -= 1;
          callback(null, { stdout: '', stderr: '' });
        }, 15);
      },
    );

    const [first, second] = await Promise.all([
      service.generateBackup('MANUAL'),
      service.generateBackup('MANUAL'),
    ]);

    expect(maxConcurrent).toBe(1);
    expect(first.filename).not.toBe(second.filename);
  });

  it('pasa -q y maxBuffer ampliado a psql en restoreBackup', async () => {
    const service = createService();
    let restoreOptions: Record<string, unknown> | undefined;
    let restoreArgs: string[] = [];

    execFileMock.mockImplementation(
      (
        _file: string,
        args: string[],
        options: Record<string, unknown>,
        callback: (
          err: Error | null,
          result?: { stdout: string; stderr: string },
        ) => void,
      ) => {
        if (args.includes('-f')) {
          restoreArgs = args;
          restoreOptions = options;
        }
        callback(null, { stdout: '9\n', stderr: '' });
      },
    );

    await service.restoreBackup({ filename: 'restore-source.sql' });

    expect(restoreArgs).toContain('-q');
    expect(restoreOptions?.maxBuffer).toBe(64 * 1024 * 1024);
  });

  it('persiste estado de respaldo, alerta ante fallos repetidos o disco bajo y protege safety-snapshot', async () => {
    const storedConfigs = new Map<string, { data: unknown }>();
    const configService = {
      get: jest
        .fn()
        .mockImplementation((name: string) =>
          name === 'PIN_PEPPER'
            ? PIN_PEPPER
            : 'postgresql://postgres:secret@localhost:5432/pizza_app',
        ),
    };
    const appConfigService = {
      getByIdOrDefault: jest.fn(async (key: string) => storedConfigs.get(key) ?? { data: {} }),
      upsert: jest.fn(async (key: string, payload: { data: unknown }) => {
        storedConfigs.set(key, payload);
        return payload;
      }),
    };
    const cloudProvider = {
      isConfigured: jest.fn().mockReturnValue(false),
      upload: jest.fn(),
      delete: jest.fn(),
      list: jest.fn().mockResolvedValue([]),
    };
    const systemLogs = {
      createProcess: jest.fn().mockResolvedValue(undefined),
    };
    const notifications = {
      emitSystemAlert: jest.fn().mockResolvedValue(undefined),
    };

    const service = new BackupsService(
      configService as never,
      appConfigService as never,
      cloudProvider as never,
      systemLogs as never,
      { getSnapshot: () => localAuthority } as never,
      { countWithoutData: async () => 0 } as never,
      notifications as never,
    );
    Object.assign(service as unknown as { storageDir: string }, {
      storageDir: tempDir,
    });
    jest.spyOn(service, 'resolveBinaryPath').mockReturnValue('pg_dump');

    // Simular disco bajo (1024 MB libres < 2048 MB configurados por defecto)
    jest.spyOn(service, 'inspectDiskSpace').mockResolvedValue({
      availableDiskBytes: 1024 * 1024 * 1024,
      availableDiskMb: 1024,
      totalDiskBytes: 50 * 1024 * 1024 * 1024,
      totalDiskMb: 51200,
    });

    execFileMock.mockImplementation(
      (
        _file: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null) => void,
      ) => {
        cb(new Error('conexión rechazada por PostgreSQL'));
      },
    );

    await expect(service.generateBackup('AUTOMATIC')).rejects.toThrow(
      InternalServerErrorException,
    );
    // Primer fallo dispara alerta de disco bajo, pero aún no fallos repetidos (umbral=2)
    expect(notifications.emitSystemAlert).toHaveBeenCalledTimes(1);
    expect(notifications.emitSystemAlert).toHaveBeenCalledWith(
      expect.stringMatching(/Espacio bajo/i),
      expect.stringMatching(/1024 MB/i),
    );

    await expect(service.generateBackup('AUTOMATIC')).rejects.toThrow(
      InternalServerErrorException,
    );
    // Segundo fallo consecutivo dispara alerta de fallos repetidos (y respeta cooldown de disco bajo)
    expect(notifications.emitSystemAlert).toHaveBeenCalledTimes(2);
    expect(notifications.emitSystemAlert).toHaveBeenLastCalledWith(
      expect.stringMatching(/Fallos repetidos/i),
      expect.stringMatching(/2 veces consecutivas/i),
    );

    const failedStatus = await service.getStatus();
    expect(failedStatus.consecutiveFailures).toBe(2);
    expect(failedStatus.repeatedFailureAlert).toBe(true);
    expect(failedStatus.lowDiskAlert).toBe(true);
    expect(failedStatus.singleDiskRisk).toBe(true);
    expect(failedStatus.lastResult).toBe('FAILED');

    // Verificar que cleanExpiredBackups protege safety-snapshot y depura backup-auto vencido
    const oldSafety = path.join(tempDir, 'safety-snapshot_old.sql');
    const oldAuto = path.join(tempDir, 'backup-auto_old.sql');
    fs.writeFileSync(oldSafety, '-- safety');
    fs.writeFileSync(oldAuto, '-- auto');
    const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldSafety, fortyDaysAgo, fortyDaysAgo);
    fs.utimesSync(oldAuto, fortyDaysAgo, fortyDaysAgo);

    const deletedCount = await service.cleanExpiredBackups();
    expect(deletedCount).toBe(1);
    expect(fs.existsSync(oldSafety)).toBe(true);
    expect(fs.existsSync(oldAuto)).toBe(false);

    // En el segundo destino solo se depuran las copias propias y vencidas
    cloudProvider.delete.mockResolvedValue(true);
    cloudProvider.list.mockResolvedValue([
      { filename: 'backup-auto_vieja.sql', sizeBytes: 1, updatedAt: fortyDaysAgo },
      { filename: 'backup-auto_nueva.sql', sizeBytes: 1, updatedAt: new Date() },
      { filename: 'contabilidad.sql', sizeBytes: 1, updatedAt: fortyDaysAgo },
    ]);
    await service.cleanExpiredBackups();
    expect(cloudProvider.delete.mock.calls).toEqual([['backup-auto_vieja.sql']]);
  });

  function dumpWith(content: string) {
    execFileMock.mockImplementation(
      (
        _file: string,
        args: string[],
        _options: unknown,
        callback: (err: Error | null, result?: unknown) => void,
      ) => {
        fs.writeFileSync(args[args.length - 1], content);
        callback(null, { stdout: '', stderr: '' });
      },
    );
  }

  function createGenerator(options = {}) {
    const service = createService(false, options);
    Object.assign(service as unknown as { storageDir: string }, {
      storageDir: path.join(tempDir, 'respaldos'),
    });
    jest.spyOn(service, 'resolveBinaryPath').mockReturnValue('pg_dump');
    return service;
  }

  it('descarta un volcado truncado y conserva la última copia válida', async () => {
    const service = createGenerator();
    dumpWith(DUMP_END);
    const valid = await service.generateBackup('MANUAL');
    dumpWith('CREATE TABLE "Order" (');
    await expect(service.generateBackup('MANUAL')).rejects.toThrow(
      /incompleto/,
    );
    expect(fs.readdirSync(path.join(tempDir, 'respaldos'))).toEqual([
      valid.filename,
    ]);
  });

  const dumpHeader = (server: string, tool: string) =>
    `--\n-- PostgreSQL database dump\n--\n\n\\restrict abc\n\n-- Dumped from database version ${server}\n-- Dumped by pg_dump version ${tool}\n`;

  it('descarta y avisa si pg_dump es más nuevo que el servidor', async () => {
    const notifications = {
      emitSystemAlert: jest.fn().mockRejectedValue(new Error('sin avisos')),
    };
    const service = createGenerator({ notifications });
    dumpWith(dumpHeader('16.16', '18.6') + DUMP_END);
    await expect(service.generateBackup('MANUAL')).rejects.toThrow(
      /pg_dump 18 no es compatible con PostgreSQL 16.*PG_DUMP_PATH/,
    );
    expect(notifications.emitSystemAlert).toHaveBeenCalledWith(
      expect.stringMatching(/versión incompatible/),
      expect.stringMatching(/versión 16/),
    );
    expect(fs.readdirSync(path.join(tempDir, 'respaldos'))).toEqual([]);
  });

  it('acepta la misma versión mayor aunque difiera la revisión', async () => {
    const service = createGenerator();
    dumpWith(dumpHeader('16.4 (Debian 16.4-1)', '16.16') + DUMP_END);
    await expect(service.generateBackup('MANUAL')).resolves.toMatchObject({
      location: 'LOCAL',
    });
  });

  it('no restaura si la copia de seguridad previa sería incompatible', async () => {
    const service = createGenerator();
    fs.mkdirSync(path.join(tempDir, 'respaldos'));
    fs.copyFileSync(
      validSqlFile,
      path.join(tempDir, 'respaldos', 'origen.sql'),
    );
    dumpWith(dumpHeader('16.16', '18.6') + DUMP_END);
    await expect(
      service.restoreBackup({ filename: 'origen.sql' }),
    ).rejects.toThrow(/no es compatible/);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it('rechaza restaurar una copia truncada antes de tocar la base', async () => {
    const service = createService();
    fs.writeFileSync(validSqlFile, 'SELECT 1;');
    await expect(
      service.restoreBackup({ filename: 'restore-source.sql' }),
    ).rejects.toThrow(BadRequestException);
    expect(service.generateBackup).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('firma cada copia y rechaza las ajenas o modificadas antes de tocar la base', async () => {
    const generator = createGenerator();
    dumpWith(DUMP_END);
    const item = await generator.generateBackup('MANUAL');
    const created = fs.readFileSync(
      path.join(tempDir, 'respaldos', item.filename),
    );
    expect(readSignedDump(created, backupKey)?.toString()).toBe(DUMP_END);
    execFileMock.mockReset();

    const service = createService();
    const snapshot = jest.spyOn(service, 'generateBackup');
    const foreign = `\\! calc\nSELECT 1;\n${DUMP_END}`;
    for (const content of [
      foreign,
      foreign + buildSignatureLine(Buffer.from(foreign), Buffer.alloc(32)),
      signed(foreign).replace('SELECT 1', 'SELECT 2'),
      `${signed(foreign)}DROP TABLE "User";\n`,
    ]) {
      fs.writeFileSync(validSqlFile, content);
      await expect(
        service.restoreBackup({ tempFilePath: validSqlFile }),
      ).rejects.toThrow(/no lleva la firma/);
    }
    expect(snapshot).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('avisa cuando el respaldo no incluye la imagen de alguna foto', async () => {
    const notifications = {
      emitSystemAlert: jest.fn().mockResolvedValue(undefined),
    };
    dumpWith(DUMP_END);
    await createGenerator({ notifications }).generateBackup('MANUAL');
    expect(notifications.emitSystemAlert).not.toHaveBeenCalled();
    await createGenerator({ notifications, missingPhotos: 2 }).generateBackup(
      'MANUAL',
    );
    expect(notifications.emitSystemAlert).toHaveBeenCalledWith(
      expect.stringMatching(/fotos/),
      expect.stringMatching(/2 foto/),
    );
  });

  it.each([
    { nodeRole: 'receiver', operationalMode: 'read_only_query' },
    { operationalMode: 'contingency' },
    { operationalMode: 'uncertain_blocked', writeEnabled: false },
    { writeEnabled: false },
  ])('no genera copias por cierre de turno sin autoridad local: %o', async (state) => {
    const service = createGenerator({ state: { ...localAuthority, ...state } });
    const generate = jest.spyOn(service, 'generateBackup');
    await service.handleShiftClosedEvent({ shiftId: 's1' });
    expect(generate).not.toHaveBeenCalled();
  });

  it('genera la copia por cierre de turno en el servidor local autorizado', async () => {
    const service = createGenerator();
    dumpWith(DUMP_END);
    const generate = jest.spyOn(service, 'generateBackup');
    await service.handleShiftClosedEvent({ shiftId: 's1' });
    expect(generate).toHaveBeenCalledWith('SHIFT_CLOSE');
  });

  it('solo da por sincronizada una réplica externa verificada', async () => {
    const external = path.join(tempDir, 'externo');
    const previous = process.env.BACKUP_EXTERNAL_DIR;
    process.env.BACKUP_EXTERNAL_DIR = external;
    try {
      const provider = new LocalFirstCloudBackupProvider();
      const service = createGenerator();
      Object.assign(service, { cloudProvider: provider });
      dumpWith(DUMP_END);
      const item = await service.generateBackup('MANUAL');
      expect(item.location).toBe('SYNCED');
      expect(fs.readdirSync(external)).toEqual([item.filename]);

      // Una réplica con otro tamaño vuelve a figurar solo como local.
      fs.writeFileSync(path.join(external, item.filename), 'cortada');
      expect((await service.listBackups())[0].location).toBe('LOCAL');

      // Con el segundo disco ausente, la copia local sigue siendo válida.
      const blocked = path.join(tempDir, 'archivo');
      fs.writeFileSync(blocked, '');
      process.env.BACKUP_EXTERNAL_DIR = path.join(blocked, 'disco');
      const local = await service.generateBackup('MANUAL');
      expect(local.location).toBe('LOCAL');
    } finally {
      if (previous === undefined) delete process.env.BACKUP_EXTERNAL_DIR;
      else process.env.BACKUP_EXTERNAL_DIR = previous;
    }
  });
});
