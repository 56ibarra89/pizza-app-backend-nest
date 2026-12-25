import {
  ConflictException,
  ValidationPipe,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import type { Server } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { HandoverController } from './controllers/handover.controller';
import type { AssumeCloudPrimaryDto } from './dto/cloud-connection.dto';
import { SyncAuthGuard } from './guards/sync-auth.guard';
import { CloudConnectionStore } from './services/cloud-connection.store';
import { CloudPrimaryService } from './services/cloud-primary.service';
import { CloudTransferService } from './services/cloud-transfer.service';
import { SyncConfigService } from './services/sync-config.service';
import { WriteAuthorityService } from './services/write-authority.service';

const COPY_ID = '3f1f3c1e-6f0e-4d3e-9d64-5a1f1b0f7a11';
const TOKEN = 'clave-de-conexion-0123456789-abcdef';
const COUNTS = {
  products: 3,
  users: 2,
  customers: 1,
  tables: 4,
  invoiceRanges: 1,
  recentOrders: 5,
  recentShifts: 1,
};
const ASSUME: AssumeCloudPrimaryDto = {
  originId: 'local-primary',
  originGeneration: 1,
  finalSequence: 20,
  generation: 2,
  countedSince: '2026-12-01T00:00:00.000Z',
  counts: COUNTS,
  requestedBy: 'ana',
};

/** Cantidades de cada tabla; los conteos de turnos y pedidos abiertos se piden con estado. */
const createCounts = (open = { shifts: 0, orders: 0 }, counts = COUNTS) => ({
  product: { count: jest.fn().mockResolvedValue(counts.products) },
  user: { count: jest.fn().mockResolvedValue(counts.users) },
  customer: { count: jest.fn().mockResolvedValue(counts.customers) },
  mesa: { count: jest.fn().mockResolvedValue(counts.tables) },
  correlativo: { count: jest.fn().mockResolvedValue(counts.invoiceRanges) },
  order: {
    count: jest.fn(({ where }: { where: object }) =>
      Promise.resolve('status' in where ? open.orders : counts.recentOrders),
    ),
  },
  shift: {
    count: jest.fn(({ where }: { where: object }) =>
      Promise.resolve('status' in where ? open.shifts : counts.recentShifts),
    ),
  },
});

describe('La nube como único servidor', () => {
  const createCloud = (options: {
    mode?: string;
    checkpoints?: unknown[];
    counts?: typeof COUNTS;
    used?: number;
    copy?: object;
    open?: { shifts: number; orders: number };
  }) => {
    let mode = options.mode ?? 'read_only_query';
    const none = { count: jest.fn().mockResolvedValue(options.used ?? 0) };
    const prisma = {
      ...createCounts(options.open, options.counts),
      ...(options.used !== undefined
        ? { order: none, shift: none, product: none, customer: none }
        : {}),
      appConfig: {
        ...none,
        findUnique: jest
          .fn()
          .mockResolvedValue(options.copy ? { data: options.copy } : null),
        upsert: jest.fn(),
        deleteMany: jest.fn(),
      },
      syncOutboxEvent: {
        count: jest.fn().mockResolvedValue(options.used === undefined ? 8 : 0),
        deleteMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest
          .fn()
          .mockResolvedValue({ sequenceNumber: 48n, generation: 2 }),
      },
      syncOriginCheckpoint: {
        count: jest.fn().mockResolvedValue(options.checkpoints?.length ?? 0),
      },
      $transaction: jest.fn((items: unknown[]) => Promise.all(items)),
    };
    const authority = {
      getOperationalMode: () => mode,
      isCloudPrimary: () => mode === 'cloud_primary',
      getEffectiveGeneration: () => 2,
      getSnapshot: () => ({ authorizedAt: '2026-12-25T00:00:00.000Z' }),
      setCopyToLocalActive: jest.fn(),
      runWithWritesClosed: jest.fn((action: () => Promise<unknown>) =>
        action(),
      ),
      assumeCloudPrimary: jest.fn(() => {
        mode = 'cloud_primary';
        return Promise.resolve();
      }),
      releaseCloudPrimary: jest.fn(() => {
        mode = 'read_only_query';
        return Promise.resolve();
      }),
    };
    const copyQueue = { queueAll: jest.fn().mockResolvedValue(true) };
    const service = new CloudPrimaryService(
      prisma as never,
      {
        getRole: () => 'receiver',
        getOriginId: () => 'heroku-cloud',
      } as never,
      authority as never,
      {
        getCheckpoints: jest.fn().mockResolvedValue(options.checkpoints ?? []),
      } as never,
      copyQueue as never,
    );
    return { service, authority, prisma, copyQueue };
  };
  const checkpoint = (changes = {}) => ({
    originId: 'local-primary',
    generation: 1,
    contiguousSequence: 20,
    pendingGaps: [],
    ...changes,
  });

  it('toma la venta sólo si recibió exactamente todo lo del local', async () => {
    const rejected = [
      { checkpoints: [] },
      { checkpoints: [checkpoint({ contiguousSequence: 19 })] },
      { checkpoints: [checkpoint({ pendingGaps: [12] })] },
      { checkpoints: [checkpoint()], counts: { ...COUNTS, products: 2 } },
    ];
    for (const options of rejected) {
      const { service, authority } = createCloud(options);
      await expect(service.assume(ASSUME)).rejects.toMatchObject({
        response: { code: 'CLOUD_COPY_INCOMPLETE' },
      });
      expect(authority.assumeCloudPrimary).not.toHaveBeenCalled();
    }

    const { service, authority } = createCloud({ checkpoints: [checkpoint()] });
    await service.assume(ASSUME);
    expect(authority.assumeCloudPrimary).toHaveBeenCalledWith(
      expect.objectContaining({
        generation: 2,
        priorOriginId: 'local-primary',
        priorContiguousSequence: 20,
      }),
    );
  });

  it('una nube que es copia de un local no empieza a vender por su cuenta', async () => {
    const copy = createCloud({ checkpoints: [checkpoint()] });
    await expect(copy.service.startStandalone('ana')).rejects.toMatchObject({
      response: { code: 'CLOUD_IS_A_COPY' },
    });
    const fresh = createCloud({});
    await fresh.service.startStandalone('ana');
    expect(fresh.authority.assumeCloudPrimary).toHaveBeenCalled();
  });

  it('sin copia sólo se retira si no registró nada', async () => {
    const release = { generation: 2, requestedBy: 'ana' };
    const used = createCloud({ mode: 'cloud_primary', used: 1 });
    await expect(used.service.release(release)).rejects.toMatchObject({
      response: { code: 'CLOUD_ALREADY_SELLING' },
    });
    expect(used.authority.releaseCloudPrimary).not.toHaveBeenCalled();

    const idle = createCloud({ mode: 'cloud_primary', used: 0 });
    await expect(idle.service.release(release)).resolves.toBeNull();
    expect(idle.authority.releaseCloudPrimary).toHaveBeenCalled();
  });

  it('entrega la venta con la copia lista y la caja cerrada, y se puede repetir', async () => {
    const release = { generation: 2, copyId: COPY_ID, requestedBy: 'ana' };
    const copy = { copyId: COPY_ID, fromSequence: 40, queuedAt: 'x' };

    const preparing = createCloud({
      mode: 'cloud_primary',
      copy: { ...copy, queuedAt: null },
    });
    await preparing.service.onApplicationBootstrap();
    await expect(preparing.service.release(release)).rejects.toMatchObject({
      response: { code: 'COPY_NOT_READY' },
    });

    const open = createCloud({
      mode: 'cloud_primary',
      copy,
      open: { shifts: 1, orders: 2 },
    });
    await open.service.onApplicationBootstrap();
    await expect(open.service.release(release)).rejects.toMatchObject({
      response: { code: 'OPEN_WORK' },
    });
    expect(open.authority.releaseCloudPrimary).not.toHaveBeenCalled();

    const ready = createCloud({ mode: 'cloud_primary', copy });
    await ready.service.onApplicationBootstrap();
    expect(ready.authority.setCopyToLocalActive).toHaveBeenCalledWith(true);
    const first = await ready.service.release(release);
    expect(first).toMatchObject({
      originId: 'heroku-cloud',
      generation: 2,
      fromSequence: 40,
      finalSequence: 48,
      eventCount: 8,
      counts: COUNTS,
    });
    await expect(ready.service.release(release)).resolves.toMatchObject({
      finalSequence: 48,
    });
    // Lo que faltara en la cola se agrega una sola vez, con las ventas cerradas.
    expect(ready.copyQueue.queueAll).toHaveBeenCalledTimes(1);
  });

  it('no prepara datos si no es la que vende', async () => {
    const { service } = createCloud({});
    await expect(service.prepareCopy(COPY_ID)).rejects.toMatchObject({
      response: { code: 'CLOUD_NOT_SELLING' },
    });
  });
});

describe('Cambio entre local y nube desde el servidor local', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traspaso-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  const createLocal = (options: {
    open?: { shifts: number; orders: number };
    unsent?: number;
    receipts?: number;
    blocked?: boolean;
    plan?: string;
  }) => {
    const values: Record<string, string> = {
      SYNC_ROLE: 'sender',
      SYNC_ORIGIN_ID: 'local-primary',
      SYNC_REMOTE_URL: 'https://nube.example.com',
      SYNC_SHARED_TOKEN: TOKEN,
      PIN_PEPPER: 'p'.repeat(40),
      SYNC_CLOUD_CONNECTION_FILE: path.join(dir, `${randomUUID()}.json`),
    };
    const env = { get: (key: string) => values[key] } as never;
    const store = new CloudConnectionStore(env);
    const config = new SyncConfigService(env, store);
    const steps: string[] = [];
    let mode = options.blocked ? 'fenced_isolated' : 'local';
    const authority = {
      getOperationalMode: () => mode,
      getEffectiveGeneration: () => 1,
      getSnapshot: () => ({
        operationalMode: mode,
        writeEnabled: mode === 'local',
      }),
      runWithWritesClosed: (action: () => Promise<unknown>) => action(),
      fenceLocalServer: jest.fn(() => {
        steps.push('bloquear local');
        mode = 'fenced_isolated';
        return Promise.resolve();
      }),
      reopenLocalWriteAuthority: jest.fn(() => {
        steps.push('abrir local');
        mode = 'local';
        return Promise.resolve();
      }),
    };
    const prisma = {
      ...createCounts(options.open),
      syncOutboxEvent: {
        count: jest.fn().mockResolvedValue(options.unsent ?? 0),
        findFirst: jest.fn().mockResolvedValue({ sequenceNumber: 20n }),
        deleteMany: jest.fn(),
      },
      syncReceipt: {
        count: jest.fn().mockResolvedValue(options.receipts ?? 8),
      },
    };
    const sender = {
      flushPendingBatches: jest.fn().mockResolvedValue({ batchesSent: 0 }),
      runWithSendingPaused: (action: () => Promise<unknown>) => action(),
      announceGeneration: jest.fn(() => {
        steps.push('anunciar');
        return Promise.resolve();
      }),
    };
    const receiver = {
      receiveBatch: jest.fn().mockResolvedValue({ rejectedEvents: [] }),
    };
    const service = new CloudTransferService(
      prisma as never,
      store,
      config,
      {
        change: (action: () => Promise<unknown>) => action(),
        runExclusive: (action: () => Promise<unknown>) => action(),
        isBusy: () => false,
        getStatus: () => Promise.resolve({ mode: store.get()?.mode }),
        verify: jest.fn().mockResolvedValue({
          url: 'https://nube.example.com',
          token: TOKEN,
          plan: options.plan ?? 'CONTINUE',
          generation: 1,
          supportsCloudOnly: true,
        }),
      } as never,
      { getStatus: jest.fn().mockResolvedValue(null) } as never,
      sender as never,
      receiver as never,
      authority as never,
    );
    /** Responde según la ruta; un `Error` equivale a no tener conexión. */
    const respond = (
      answers: Record<string, { status: number; body?: unknown } | Error>,
    ) =>
      jest.spyOn(global, 'fetch').mockImplementation((input) => {
        const route = new URL(input as string).pathname.replace('/sync/', '');
        steps.push(route);
        const answer = answers[route] ?? { status: 204 };
        if (answer instanceof Error) return Promise.reject(answer);
        return Promise.resolve({
          ok: answer.status < 300,
          status: answer.status,
          text: () =>
            Promise.resolve(answer.body ? JSON.stringify(answer.body) : ''),
        } as Response);
      });
    return { service, store, authority, prisma, sender, steps, respond };
  };
  const rejection = (code: string) => ({
    status: 409,
    body: { code, message: code },
  });
  const offline = new Error('sin conexión');

  it('bloquea el local antes de pedir a la nube que venda', async () => {
    const local = createLocal({});
    const fetchMock = local.respond({});
    await local.service.handOverToCloud('ana');

    expect(local.steps).toEqual(['bloquear local', 'handover/assume']);
    expect(
      JSON.parse(fetchMock.mock.calls[0][1]?.body as string),
    ).toMatchObject({
      originId: 'local-primary',
      finalSequence: 20,
      generation: 2,
      counts: COUNTS,
    });
    expect(local.store.get()).toMatchObject({
      mode: 'CLOUD_ONLY',
      transfer: null,
    });
  });

  it('no cambia con la caja abierta ni con datos sin enviar', async () => {
    const open = createLocal({ open: { shifts: 1, orders: 0 } });
    await expect(open.service.handOverToCloud('ana')).rejects.toMatchObject({
      response: { code: 'OPEN_WORK' },
    });
    const unsent = createLocal({ unsent: 3 });
    await expect(unsent.service.handOverToCloud('ana')).rejects.toMatchObject({
      response: { code: 'CLOUD_COPY_INCOMPLETE' },
    });
    for (const { authority } of [open, unsent]) {
      expect(authority.fenceLocalServer).not.toHaveBeenCalled();
    }
  });

  it('si la nube rechaza el cambio, el local vuelve a vender', async () => {
    const local = createLocal({});
    local.respond({ 'handover/assume': rejection('CLOUD_COPY_INCOMPLETE') });
    await expect(local.service.handOverToCloud('ana')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(local.steps).toEqual([
      'bloquear local',
      'handover/assume',
      'handover/release',
      'anunciar',
      'abrir local',
    ]);
    expect(local.store.get()).toMatchObject({
      mode: 'LOCAL_AND_CLOUD',
      transfer: null,
    });
  });

  it('sin respuesta el local sigue bloqueado hasta que alguien confirma', async () => {
    const local = createLocal({});
    local.respond({
      'handover/assume': offline,
      'handover/release': offline,
    });
    await local.service.handOverToCloud('ana');
    expect(local.store.get()?.transfer).toMatchObject({
      direction: 'TO_CLOUD',
    });
    await expect(local.service.cancelHandover({}, 'ana')).rejects.toMatchObject(
      {
        response: { code: 'PREVIOUS_CLOUD_UNREACHABLE' },
      },
    );
    expect(local.authority.reopenLocalWriteAuthority).not.toHaveBeenCalled();

    await local.service.cancelHandover(
      { confirmPreviousCloudIdle: true },
      'ana',
    );
    expect(local.authority.reopenLocalWriteAuthority).toHaveBeenCalledWith(
      expect.objectContaining({ nextGeneration: 3 }),
    );
    // Queda anotado para retirar a la nube en cuanto responda.
    expect(local.store.get()?.transfer).toMatchObject({ cancelled: true });
    local.respond({});
    await local.service.advance();
    expect(local.steps.at(-1)).toBe('handover/release');
    expect(local.store.get()?.transfer).toBeNull();
  });

  it('no se cancela si la nube ya vendió', async () => {
    const local = createLocal({});
    local.respond({
      'handover/assume': offline,
      'handover/release': rejection('CLOUD_ALREADY_SELLING'),
    });
    await local.service.handOverToCloud('ana');
    await expect(
      local.service.cancelHandover({ confirmPreviousCloudIdle: true }, 'ana'),
    ).rejects.toMatchObject({ code: 'CLOUD_ALREADY_SELLING' });
    expect(local.authority.reopenLocalWriteAuthority).not.toHaveBeenCalled();
    expect(local.store.get()).toMatchObject({
      mode: 'CLOUD_ONLY',
      transfer: null,
    });
  });

  const released = {
    originId: 'heroku-cloud',
    generation: 2,
    fromSequence: 40,
    finalSequence: 48,
    eventCount: 8,
    countedSince: '2026-12-01T00:00:00.000Z',
    counts: COUNTS,
  };
  const copyAnswers = {
    'handover/copy': {
      status: 200,
      body: { originId: 'heroku-cloud', generation: 2, prepared: true },
    },
    'export-outbox': { status: 200, body: { batch: null } },
    'handover/release': { status: 200, body: released },
  };
  const bringBack = async (receipts: number) => {
    const local = createLocal({
      blocked: true,
      plan: 'BRING_FROM_CLOUD',
      receipts,
    });
    local.respond(copyAnswers);
    await local.service.bringFromCloud(
      { url: 'https://nube.example.com' },
      'ana',
    );
    await local.service.advance();
    return local;
  };

  it('el local vende cuando la nube cerró y se comprobó que llegó todo', async () => {
    const local = await bringBack(8);
    local.steps.length = 0;
    await local.service.finishReturn('ana');
    expect(local.steps).toEqual([
      'handover/copy',
      'handover/release',
      'export-outbox',
      'anunciar',
      'abrir local',
      'handover/copy-complete',
    ]);
    expect(local.authority.reopenLocalWriteAuthority).toHaveBeenCalledWith(
      expect.objectContaining({
        nextGeneration: 3,
        priorOriginId: 'heroku-cloud',
        priorContiguousSequence: 48,
      }),
    );
    expect(local.store.get()).toMatchObject({
      mode: 'LOCAL_AND_CLOUD',
      transfer: null,
    });
  });

  it('no abre el local si falta un dato, y si la nube tiene caja abierta sigue vendiendo ella', async () => {
    const incomplete = await bringBack(7);
    await expect(incomplete.service.finishReturn('ana')).rejects.toMatchObject({
      code: 'COPY_INCOMPLETE',
    });
    expect(
      incomplete.authority.reopenLocalWriteAuthority,
    ).not.toHaveBeenCalled();
    expect(incomplete.store.get()?.transfer).toMatchObject({
      finishRequestedBy: 'ana',
    });

    const open = await bringBack(8);
    open.respond({
      ...copyAnswers,
      'handover/release': rejection('OPEN_WORK'),
    });
    await expect(open.service.finishReturn('ana')).rejects.toMatchObject({
      code: 'OPEN_WORK',
    });
    expect(open.store.get()?.transfer).toMatchObject({
      finishRequestedBy: null,
    });
  });
});

describe('Autoridad de la nube en «Solo nube»', () => {
  const values: Record<string, string> = {
    SYNC_ROLE: 'receiver',
    SYNC_ORIGIN_ID: 'heroku-cloud',
    SYNC_SHARED_TOKEN: TOKEN,
    POS_OPERATIONAL_MODE: 'read_only_query',
  };
  const createState = () => {
    let state: Record<string, unknown> | null = null;
    return {
      writeAuthorityState: {
        findUnique: () => Promise.resolve(state),
        upsert: ({ create, update }: Record<'create' | 'update', object>) => {
          state = { ...(state ?? create), ...update };
          return Promise.resolve(state);
        },
      },
      writeAuthorityTransition: { create: jest.fn() },
    };
  };
  const start = async (prisma: ReturnType<typeof createState>) => {
    const authority = new WriteAuthorityService(
      prisma as never,
      new SyncConfigService({ get: (key: string) => values[key] } as never),
    );
    await authority.initializeAuthorityOnStartup({ skipRemoteProbe: true });
    return authority;
  };
  const assume = (generation: number) => ({
    generation,
    priorOriginId: 'local-primary',
    priorGeneration: 1,
    priorContiguousSequence: 20,
    actorUsername: 'ana',
    reason: 'prueba',
  });

  it('vende tras un reinicio y no acepta un pedido viejo después de retirarse', async () => {
    const prisma = createState();
    const cloud = await start(prisma);
    expect(cloud.isCloudPrimary()).toBe(false);
    await cloud.assumeCloudPrimary(assume(2));
    await cloud.assumeCloudPrimary(assume(2));

    const restarted = await start(prisma);
    expect(restarted.getSnapshot()).toMatchObject({
      operationalMode: 'cloud_primary',
      writeEnabled: true,
      generation: 2,
    });
    expect(restarted.capturesOnlyDeletions()).toBe(true);
    restarted.setCopyToLocalActive(true);
    expect(restarted.capturesOnlyDeletions()).toBe(false);

    await restarted.releaseCloudPrimary({
      generation: 2,
      actorUsername: 'ana',
      reason: 'prueba',
    });
    await expect(restarted.assumeCloudPrimary(assume(2))).rejects.toMatchObject(
      { response: { code: 'CLOUD_CANNOT_ASSUME' } },
    );
    expect((await start(prisma)).getSnapshot()).toMatchObject({
      operationalMode: 'read_only_query',
      writeEnabled: false,
    });
  });
});

describe('Contrato HTTP del traspaso', () => {
  let app: INestApplication<Server>;
  const cloud = {
    assume: jest.fn().mockResolvedValue(undefined),
    prepareCopy: jest.fn().mockResolvedValue({ prepared: false }),
    release: jest.fn().mockResolvedValue({ finalSequence: 1 }),
    completeCopy: jest.fn().mockResolvedValue(undefined),
  };
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [HandoverController],
      providers: [
        SyncAuthGuard,
        { provide: CloudPrimaryService, useValue: cloud },
        {
          provide: SyncConfigService,
          useValue: {
            getSharedToken: () => TOKEN,
            isReceiverEnabled: () => true,
            isEnabled: () => true,
            getRole: () => 'receiver',
          },
        },
      ],
    }).compile();
    app = module.createNestApplication();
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

  it('exige la clave de conexión y valida cada solicitud', async () => {
    const post = (route: string, token = TOKEN) =>
      request(app.getHttpServer())
        .post(`/sync/handover/${route}`)
        .set('authorization', `Bearer ${token}`);
    for (const route of ['assume', 'copy', 'release', 'copy-complete']) {
      await post(route, 'otra-clave-0123456789-0123456789').expect(401);
      await post(route).send({}).expect(400);
    }
    await post('assume')
      .send({ ...ASSUME, counts: { ...COUNTS, products: -1 } })
      .expect(400);
    await post('assume').send(ASSUME).expect(204);
    await post('copy').send({ copyId: COPY_ID }).expect(200);
    await post('release')
      .send({ generation: 2, requestedBy: 'ana' })
      .expect(200);
    await post('copy-complete').send({ copyId: COPY_ID }).expect(204);
    expect(cloud.assume).toHaveBeenCalledTimes(1);
  });
});
