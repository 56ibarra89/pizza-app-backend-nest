import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as fs from 'node:fs';
import type { Server } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { RolesGuard } from '../common/guards/roles.guard';
import { toAuditJson } from '../system-logs/audit/audit-value.util';
import { CloudConnectionController } from './controllers/cloud-connection.controller';
import type { SyncReceiverProfileDto } from './dto/cloud-connection.dto';
import { SYNC_ENTITY_TYPES } from './entities/sync-payload.types';
import { CloudConnectionService } from './services/cloud-connection.service';
import { CloudPrimaryService } from './services/cloud-primary.service';
import { CloudTransferService } from './services/cloud-transfer.service';
import { CloudConnectionStore } from './services/cloud-connection.store';
import type { CloudFullSendService } from './services/cloud-full-send.service';
import { SyncConfigService } from './services/sync-config.service';
import { SyncOutboxWriterService } from './services/sync-outbox-writer.service';
import type { SyncSenderService } from './services/sync-sender.service';
import type { WriteAuthorityService } from './services/write-authority.service';

const ENV_TOKEN = 'clave-del-archivo-env-0123456789';
const NEW_TOKEN = 'clave-de-la-nube-nueva-0123456789';
const OLD_CLOUD = 'https://nube-anterior.example.com';
const NEW_CLOUD = 'https://nube-nueva.example.com';

describe('Conexión con la nube configurada desde el programa', () => {
  let dir: string;
  let values: Record<string, string>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nube-'));
    values = {
      SYNC_ROLE: 'sender',
      SYNC_ORIGIN_ID: 'local-primary',
      SYNC_REMOTE_URL: OLD_CLOUD,
      SYNC_SHARED_TOKEN: ENV_TOKEN,
      PIN_PEPPER: 'p'.repeat(40),
      SYNC_CLOUD_CONNECTION_FILE: path.join(dir, 'conexion.json'),
    };
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  const createStore = () =>
    new CloudConnectionStore({ get: (key: string) => values[key] } as never);
  const createConfig = (store: CloudConnectionStore) =>
    new SyncConfigService(
      { get: (key: string) => values[key] } as never,
      store,
    );

  const createHarness = (options: {
    profile?: Partial<SyncReceiverProfileDto>;
    status?: number;
    lastConfirmed?: number | null;
    pending?: number;
    previousCloud?: { operationalMode: string; writeEnabled: boolean } | null;
    authority?: { operationalMode: string; writeEnabled: boolean };
  }) => {
    const store = createStore();
    const config = createConfig(store);
    const outbox = {
      findFirst: jest
        .fn()
        .mockResolvedValue(
          options.lastConfirmed === null
            ? null
            : { sequenceNumber: BigInt(options.lastConfirmed ?? 205) },
        ),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(options.pending ?? 0),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn(),
    };
    const prisma = {
      syncOutboxEvent: outbox,
      $queryRaw: jest.fn().mockResolvedValue([{ value: 300n }]),
      $transaction: jest.fn((items: unknown[]) => Promise.all(items)),
    };
    const fullSend = {
      getStatus: jest.fn().mockResolvedValue(null),
      getLastSequence: jest.fn().mockResolvedValue(210),
      prepareIfNeeded: jest.fn().mockResolvedValue(undefined),
    };
    const probe = jest.fn(() =>
      options.previousCloud === null
        ? Promise.reject(new Error('sin conexión'))
        : Promise.resolve(
            options.previousCloud ?? {
              operationalMode: 'read_only_query',
              writeEnabled: false,
            },
          ),
    );
    const service = new CloudConnectionService(
      prisma as never,
      store,
      config,
      {
        runWithSendingPaused: (action: () => Promise<unknown>) => action(),
        flushPendingBatches: jest.fn().mockResolvedValue({}),
      } as unknown as SyncSenderService,
      fullSend as unknown as CloudFullSendService,
      {
        getSnapshot: () =>
          options.authority ?? { operationalMode: 'local', writeEnabled: true },
        getEffectiveGeneration: () => 1,
        isCloudPrimary: () => false,
        probeRemoteAuthority: probe,
      } as unknown as WriteAuthorityService,
      { pepperFingerprint: () => 'misma-huella' } as never,
      { canStartStandalone: () => Promise.resolve(false) } as never,
    );
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: (options.status ?? 200) < 300,
      status: options.status ?? 200,
      json: () =>
        Promise.resolve({
          nodeOriginId: 'nube-nueva',
          operationalMode: 'read_only_query',
          writeEnabled: false,
          activeOriginId: null,
          generation: 1,
          supportedEntityTypes: [...SYNC_ENTITY_TYPES],
          pinPepperFingerprint: 'misma-huella',
          checkpoint: null,
          hasOrders: false,
          ...options.profile,
        }),
    } as Response);
    return { store, config, service, outbox, fullSend, fetchMock, probe };
  };
  const newCloud = { url: NEW_CLOUD, token: NEW_TOKEN };

  it('sin nada guardado sigue usando las variables del servidor', () => {
    const config = createConfig(createStore());
    expect(config.getRemoteBaseUrl()).toBe(OLD_CLOUD);
    expect(config.getSharedToken()).toBe(ENV_TOKEN);
    expect(config.getCloudSequenceBase()).toEqual({
      afterSequence: 0,
      baseSequence: 0,
    });
  });

  it('guarda la clave cifrada, la aplica sin reiniciar y la recupera al arrancar', async () => {
    const { service, config } = createHarness({});
    const status = await service.save(newCloud, 'admin');

    expect(config.getRemoteBaseUrl()).toBe(NEW_CLOUD);
    expect(config.getSharedToken()).toBe(NEW_TOKEN);
    const content = fs.readFileSync(values.SYNC_CLOUD_CONNECTION_FILE, 'utf8');
    expect(content).not.toContain(NEW_TOKEN);
    expect(JSON.stringify(status)).not.toContain(NEW_TOKEN);
    expect(createConfig(createStore()).getSharedToken()).toBe(NEW_TOKEN);
  });

  it('la auditoría oculta la clave recibida', () => {
    expect(JSON.stringify(toAuditJson(newCloud))).not.toContain(NEW_TOKEN);
  });

  it('un archivo ilegible no vuelve a la nube anterior ni se toma como sin nube', () => {
    fs.writeFileSync(values.SYNC_CLOUD_CONNECTION_FILE, '{ dañado');
    const config = createConfig(createStore());
    expect(config.isCloudConnectionUnreadable()).toBe(true);
    expect(config.getRemoteBaseUrl()).toBeNull();
    expect(config.isSenderEnabled()).toBe(false);
  });

  it('una nube vacía recibe todo y la cola de la anterior se descarta', async () => {
    const { service, store, outbox, fullSend } = createHarness({});
    await expect(service.test(newCloud)).resolves.toMatchObject({
      plan: 'FULL_SEND',
      warnings: [],
    });
    await service.save(newCloud, 'admin');
    expect(store.get()).toMatchObject({
      afterSequence: 210,
      baseSequence: 0,
      fullSend: { fromSequence: 210, queuedAt: null },
    });
    expect(outbox.deleteMany).toHaveBeenCalledWith({
      where: { sequenceNumber: { lte: 210n }, status: { not: 'CONFIRMED' } },
    });
    expect(fullSend.prepareIfNeeded).toHaveBeenCalled();
  });

  it('si sólo cambia el enlace de la misma nube, continúa sin reenviar', async () => {
    const { service, store, outbox } = createHarness({
      profile: {
        checkpoint: { contiguousSequence: 205, highestSequenceSeen: 205 },
        hasOrders: true,
      },
    });
    await service.save(newCloud, 'admin');
    expect(store.get()).toMatchObject({ afterSequence: 0, fullSend: null });
    expect(outbox.deleteMany).not.toHaveBeenCalled();
  });

  it('una nube atrasada recibe todo y también las eliminaciones que no conoció', async () => {
    const { service, store, outbox } = createHarness({
      profile: {
        checkpoint: { contiguousSequence: 120, highestSequenceSeen: 120 },
      },
    });
    outbox.findMany.mockResolvedValue([
      { entityType: 'USER', entityId: 'u1', operation: 'DELETE', payload: {} },
    ]);
    const result = await service.test(newCloud);
    expect(result.warnings).toEqual(['CLOUD_HAS_PREVIOUS_DATA']);
    await service.save(newCloud, 'admin');
    expect(store.get()).toMatchObject({ baseSequence: 120 });
    expect(outbox.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'vende',
      { operationalMode: 'contingency' },
      'CLOUD_NOT_AVAILABLE_AS_COPY',
    ],
    [
      'es este mismo servidor',
      { nodeOriginId: 'local-primary' },
      'CLOUD_NOT_AVAILABLE_AS_COPY',
    ],
    ['tiene ventas ajenas', { hasOrders: true }, 'CLOUD_BELONGS_TO_OTHER_DATA'],
    [
      'recibió datos más nuevos que este servidor',
      { checkpoint: { contiguousSequence: 900, highestSequenceSeen: 900 } },
      'CLOUD_BELONGS_TO_OTHER_DATA',
    ],
    [
      'no conoce todos los datos',
      { supportedEntityTypes: ['ORDER' as const] },
      'CLOUD_OUTDATED',
    ],
  ])('rechaza una nube que %s', async (_name, profile, code) => {
    const { service, store } = createHarness({ profile });
    await expect(service.save(newCloud, 'admin')).rejects.toMatchObject({
      response: { code },
    });
    expect(store.get()).toBeNull();
  });

  it.each([
    [401, 'CLOUD_KEY_REJECTED'],
    [403, 'CLOUD_NOT_PREPARED'],
    [404, 'CLOUD_OUTDATED'],
    [500, 'CLOUD_UNEXPECTED_RESPONSE'],
  ])('explica la respuesta %i de la nube', async (status, code) => {
    const { service } = createHarness({ status });
    await expect(service.test(newCloud)).rejects.toMatchObject({
      response: { code },
    });
  });

  it('no envía la clave guardada a otro enlace ni acepta enlaces inseguros', async () => {
    const { service, fetchMock } = createHarness({});
    await expect(service.test({ url: NEW_CLOUD })).rejects.toMatchObject({
      response: { code: 'CLOUD_KEY_REQUIRED' },
    });
    for (const url of [
      'http://nube.example.com',
      'https://u:p@nube.example.com',
      'https://nube.example.com?x=1',
    ]) {
      await expect(
        service.test({ url, token: NEW_TOKEN }),
      ).rejects.toMatchObject({ response: { code: 'CLOUD_URL_INVALID' } });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    await service.test({ url: OLD_CLOUD });
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({
      Authorization: `Bearer ${ENV_TOKEN}`,
    });
  });

  it('avisa si los PIN no servirán en esa nube', async () => {
    const { service } = createHarness({
      profile: { pinPepperFingerprint: 'otra' },
    });
    expect((await service.test(newCloud)).warnings).toEqual(['PIN_NOT_SHARED']);
  });

  it('no cambia si la nube anterior vende, y pide confirmar si no responde', async () => {
    const active = createHarness({
      previousCloud: { operationalMode: 'contingency', writeEnabled: true },
    });
    await expect(
      active.service.save(
        { ...newCloud, confirmPreviousCloudIdle: true },
        'admin',
      ),
    ).rejects.toMatchObject({ response: { code: 'PREVIOUS_CLOUD_ACTIVE' } });

    const offline = createHarness({ previousCloud: null });
    await expect(offline.service.save(newCloud, 'admin')).rejects.toMatchObject(
      {
        response: { code: 'PREVIOUS_CLOUD_UNREACHABLE' },
      },
    );
    await offline.service.save(
      { ...newCloud, confirmPreviousCloudIdle: true },
      'admin',
    );
    expect(offline.config.getRemoteBaseUrl()).toBe(NEW_CLOUD);
  });

  it('no permite cambios desde la nube ni con el local sin autoridad', async () => {
    const blocked = createHarness({
      authority: { operationalMode: 'uncertain_blocked', writeEnabled: false },
    });
    await expect(blocked.service.save(newCloud, 'a')).rejects.toMatchObject({
      response: { code: 'LOCAL_WITHOUT_AUTHORITY' },
    });
    values.SYNC_ROLE = 'receiver';
    const cloud = createHarness({});
    await expect(cloud.service.save(newCloud, 'a')).rejects.toMatchObject({
      response: { code: 'NOT_LOCAL_SERVER' },
    });
    await expect(cloud.service.getStatus()).resolves.toMatchObject({
      editable: false,
      url: null,
    });
  });

  describe('solo local', () => {
    it('no quita la nube si le faltan cambios, salvo que se acepte', async () => {
      const { service, config } = createHarness({ pending: 3 });
      await expect(service.disconnect({}, 'admin')).rejects.toMatchObject({
        response: { code: 'CLOUD_HAS_UNSENT_CHANGES' },
      });
      expect(config.getRemoteBaseUrl()).toBe(OLD_CLOUD);
      await service.disconnect({ acceptUnsentChanges: true }, 'admin');
      expect(config.getRemoteBaseUrl()).toBeNull();
      expect(config.isSenderEnabled()).toBe(false);
      expect(service.getAddress()).toEqual({ mode: 'LOCAL_ONLY', url: null });
    });

    it('sólo guarda eliminaciones en la cola y al volver envía todo', async () => {
      const { service, config, store } = createHarness({
        profile: {
          checkpoint: { contiguousSequence: 205, highestSequenceSeen: 205 },
        },
      });
      await service.disconnect({}, 'admin');
      const create = jest.fn();
      const writer = new SyncOutboxWriterService(config);
      const tx = {
        syncOutboxEvent: { create },
        shift: { findUnique: jest.fn() },
        customer: { findUnique: jest.fn() },
      };
      await writer.recordOrderDeletion(tx as never, 'orden');
      expect(create).toHaveBeenCalledTimes(1);

      // Vuelve a la misma nube sin escribir la clave otra vez.
      await service.save({ url: OLD_CLOUD }, 'admin');
      expect(store.get()).toMatchObject({
        mode: 'LOCAL_AND_CLOUD',
        baseSequence: 205,
      });
      expect(store.get()?.fullSend).not.toBeNull();
    });
  });

  describe('contrato HTTP', () => {
    let app: INestApplication<Server>;
    const cloud = {
      getStatus: jest.fn().mockResolvedValue({ mode: 'LOCAL_ONLY' }),
      getAddress: jest.fn().mockReturnValue({ mode: null, url: null }),
      test: jest.fn().mockResolvedValue({ plan: 'FULL_SEND' }),
      save: jest.fn().mockResolvedValue({}),
      disconnect: jest.fn().mockResolvedValue({}),
      restartFullSend: jest.fn().mockResolvedValue({}),
    };
    let role = 'sender';
    const transfer = {
      handOverToCloud: jest.fn().mockResolvedValue({ mode: 'CLOUD_ONLY' }),
      cancelHandover: jest.fn().mockResolvedValue({}),
      bringFromCloud: jest.fn().mockResolvedValue({}),
      finishReturn: jest.fn().mockResolvedValue({}),
    };
    const primary = {
      startStandalone: jest.fn().mockResolvedValue(undefined),
    };
    beforeAll(async () => {
      const module = await Test.createTestingModule({
        controllers: [CloudConnectionController],
        providers: [
          RolesGuard,
          { provide: CloudConnectionService, useValue: cloud },
          { provide: CloudTransferService, useValue: transfer },
          { provide: CloudPrimaryService, useValue: primary },
          {
            provide: SyncConfigService,
            useValue: { getRole: () => role },
          },
        ],
      }).compile();
      app = module.createNestApplication();
      app.use(
        (
          req: { headers: Record<string, string>; user?: unknown },
          _res: unknown,
          next: () => void,
        ) => {
          req.user = {
            username: 'ana',
            role: req.headers['x-role'] ?? 'admin',
            permissions: (req.headers['x-permissions'] ?? '').split(','),
          };
          next();
        },
      );
      app.useGlobalGuards(module.get(RolesGuard));
      app.useGlobalPipes(
        new ValidationPipe({
          transform: true,
          whitelist: true,
          forbidNonWhitelisted: true,
        }),
      );
      await app.init();
    });
    afterAll(() => app.close());

    it('exige administrar la configuración y valida el cuerpo', async () => {
      const http = request(app.getHttpServer());
      await http.put('/sync/cloud').send(newCloud).expect(403);
      await http
        .put('/sync/cloud')
        .set('x-permissions', 'settings.read')
        .send(newCloud)
        .expect(403);
      await http
        .post('/sync/cloud/full-send')
        .set('x-role', 'cajero')
        .set('x-permissions', 'settings.manage')
        .expect(403);
      await http
        .put('/sync/cloud')
        .set('x-permissions', 'settings.manage')
        .send({ url: NEW_CLOUD, token: 'corta' })
        .expect(400);
      await http
        .put('/sync/cloud')
        .set('x-permissions', 'settings.manage')
        .send(newCloud)
        .expect(200);
      expect(cloud.save).toHaveBeenCalledWith(
        expect.objectContaining(newCloud),
        'ana',
      );
    });

    it('sólo quien administra puede cambiar cuál servidor vende', async () => {
      const http = request(app.getHttpServer());
      for (const path of [
        'cloud-only',
        'cloud-only/cancel',
        'return-to-local',
        'return-to-local/finish',
      ]) {
        await http
          .post(`/sync/cloud/${path}`)
          .set('x-role', 'cajero')
          .set('x-permissions', 'settings.manage')
          .send(newCloud)
          .expect(403);
      }
      const post = (path: string) =>
        http
          .post(`/sync/cloud/${path}`)
          .set('x-permissions', 'settings.manage');
      await post('return-to-local').send({ url: 1 }).expect(400);
      await post('return-to-local').send(newCloud).expect(200);
      await post('return-to-local/finish').expect(200);
      await post('cloud-only/cancel')
        .send({ confirmPreviousCloudIdle: true })
        .expect(200);
      await post('cloud-only').expect(200, { mode: 'CLOUD_ONLY' });
      expect(transfer.handOverToCloud).toHaveBeenCalledWith('ana');
      expect(primary.startStandalone).not.toHaveBeenCalled();

      role = 'receiver';
      await post('cloud-only').expect(200);
      role = 'sender';
      expect(primary.startStandalone).toHaveBeenCalledWith('ana');
      expect(transfer.handOverToCloud).toHaveBeenCalledTimes(1);
    });

    it('cualquier sesión conoce la dirección, pero no el estado', async () => {
      const http = request(app.getHttpServer());
      await http
        .get('/sync/cloud/address')
        .set('x-role', 'cajero')
        .expect(200, { mode: null, url: null });
      await http.get('/sync/cloud').set('x-role', 'cajero').expect(403);
    });
  });
});
