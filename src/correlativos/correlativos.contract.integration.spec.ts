import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PrismaService } from '../prisma/prisma.service';
import { SyncConfigService } from '../sync/services/sync-config.service';
import { SyncOutboxWriterService } from '../sync/services/sync-outbox-writer.service';
import { SyncReceiverService } from '../sync/services/sync-receiver.service';
import { CorrelativosController } from './controllers/correlativos.controller';
import { CORRELATIVOS_REPOSITORY } from './interfaces/correlativos.repository';
import { PrismaCorrelativosRepository } from './repositories/prisma-correlativos.repository';
import { CorrelativosService } from './services/correlativos.service';

type Row = Record<string, any>;

/** Base en memoria con sólo las operaciones que usa el repositorio. */
function createPrisma(rows: Row[], orders: Row[] = [], events: Row[] = []) {
  const matches = (row: Row, where: Row = {}) =>
    Object.entries(where).every(([key, value]) =>
      value && typeof value === 'object' && 'not' in value
        ? row[key] !== value.not
        : row[key] === value,
    );
  const prisma = {
    $transaction: (work: (tx: unknown) => unknown) => work(prisma),
    order: {
      count: async ({ where }: Row) =>
        orders.filter((row) => matches(row, where)).length,
    },
    syncOutboxEvent: {
      create: async ({ data }: Row) => events.push(data),
    },
    correlativo: {
      deleteMany: async ({ where }: Row) => {
        rows.splice(
          rows.findIndex((row) => row.id === where.id),
          1,
        );
      },
      findMany: async ({ where }: Row = {}) =>
        rows.filter((row) => matches(row, where)),
      findUnique: async ({ where }: Row) =>
        rows.find((row) => row.id === where.id) ?? null,
      updateMany: async ({ where, data }: Row) => {
        rows
          .filter((row) => matches(row, where))
          .forEach((row) => Object.assign(row, data));
      },
      create: async ({ data }: Row) => {
        const row = { id: `c${rows.length + 1}`, createdAt: new Date(), ...data };
        rows.push(row);
        return row;
      },
      update: async ({ where, data }: Row) => {
        const row = rows.find((item) => item.id === where.id)!;
        Object.entries(data).forEach(([key, value]) => {
          if (value !== undefined) row[key] = value;
        });
        return row;
      },
    },
  };
  return prisma;
}

describe('Correlativos (HTTP)', () => {
  let app: INestApplication;
  let rows: Row[];
  let orders: Row[];
  let events: Row[];

  const body = (changes: Row = {}) => ({
    documentType: 'FACTURA',
    resolutionNumber: 'RES-LOC',
    prefix: 'LOC-',
    startNumber: 1,
    endNumber: 1000,
    issueDate: '2026-12-01',
    expirationDate: '2027-12-31',
    status: 'ACTIVO',
    ...changes,
  });
  const emergency = (changes: Row = {}) =>
    body({
      resolutionNumber: 'RES-EMG',
      prefix: 'EMG-',
      status: 'RESERVADO',
      ...changes,
    });
  const post = (payload: Row) =>
    request(app.getHttpServer()).post('/correlativos').send(payload);

  beforeEach(async () => {
    rows = [];
    orders = [];
    events = [];
    const settings: Row = {
      SYNC_ROLE: 'sender',
      SYNC_ORIGIN_ID: 'local-primary',
      SYNC_OUTBOX_ENABLED: 'true',
      SYNC_REMOTE_URL: 'https://nube.example',
      SYNC_SHARED_TOKEN: 'x'.repeat(40),
    };
    const outbox = new SyncOutboxWriterService(
      new SyncConfigService({ get: (key: string) => settings[key] } as never),
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [CorrelativosController],
      providers: [
        CorrelativosService,
        { provide: PrismaService, useValue: createPrisma(rows, orders, events) },
        {
          provide: CORRELATIVOS_REPOSITORY,
          inject: [PrismaService],
          useFactory: (prisma: PrismaService) =>
            new PrismaCorrelativosRepository(prisma, outbox),
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
  });

  afterEach(() => app.close());

  it('guarda el rango reservado sin desactivar el rango del día a día', async () => {
    await post(body()).expect(201);
    await post(emergency()).expect(201);
    expect(rows.map((row) => row.status)).toEqual(['ACTIVO', 'RESERVADO']);
  });

  it('exige serie propia y sin cruces en ambos sentidos', async () => {
    await post(body()).expect(201);
    await post(emergency({ prefix: '' })).expect(400);
    await post(emergency({ prefix: 'LOC-', startNumber: 900 })).expect(400);
    await post(emergency()).expect(201);
    await post(body({ prefix: 'EMG-' })).expect(400);
    expect(rows).toHaveLength(2);
    expect(rows[0].status).toBe('ACTIVO');
  });

  it('no permite pasar un rango reservado a uso diario', async () => {
    await post(emergency()).expect(201);
    await request(app.getHttpServer())
      .patch(`/correlativos/${rows[0].id}`)
      .send({ status: 'ACTIVO' })
      .expect(400);
    expect(rows[0].status).toBe('RESERVADO');
  });

  it('guarda sólo el dato editado de un talonario', async () => {
    await post(body()).expect(201);
    await request(app.getHttpServer())
      .patch(`/correlativos/${rows[0].id}`)
      .send({ endNumber: 1500 })
      .expect(200);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      resolutionNumber: 'RES-LOC',
      startNumber: 1,
      endNumber: 1500,
    });
  });

  it('no elimina un talonario con facturas emitidas', async () => {
    await post(body()).expect(201);
    orders.push({ invoiceCorrelativoId: rows[0].id });
    events.length = 0;
    const res = await request(app.getHttpServer())
      .delete(`/correlativos/${rows[0].id}`)
      .expect(400);
    expect(res.body.message).toBe(
      'No se puede eliminar: la resolución RES-LOC ya tiene facturas emitidas (1). Si ya no se usa, edítalo y cambia su estado a Vencido.',
    );
    expect(rows).toHaveLength(1);
    expect(events).toHaveLength(0);
  });

  it('elimina en ambos servidores un talonario sin facturas', async () => {
    await post(emergency()).expect(201);
    const { id } = rows[0];
    events.length = 0;
    await request(app.getHttpServer()).delete(`/correlativos/${id}`).expect(200);
    await request(app.getHttpServer()).delete(`/correlativos/${id}`).expect(404);
    expect(rows).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      entityType: 'CORRELATIVO',
      entityId: id,
      operation: 'DELETE',
    });

    const cloud = {
      $queryRaw: jest.fn(),
      syncReceipt: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
      },
      syncOriginCheckpoint: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn(),
      },
      syncEntityVersion: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn(),
      },
      correlativo: { deleteMany: jest.fn(), upsert: jest.fn() },
    };
    const receiver = new SyncReceiverService({
      $transaction: (work: (tx: unknown) => unknown) => work(cloud),
    } as never);
    const received = await receiver.receiveBatch({
      contractVersion: 1,
      originId: 'local-primary',
      generation: 1,
      sentAt: new Date().toISOString(),
      events: [
        {
          eventId: 'baja',
          sequenceNumber: 1,
          schemaVersion: 1,
          entityType: 'CORRELATIVO',
          entityId: id,
          operation: events[0].operation,
          entityVersionAt: new Date(events[0].entityVersionAt).toISOString(),
          businessDate: '2026-12-24',
          payload: events[0].payload,
        },
      ],
    });
    expect(received.confirmedEventIds).toEqual(['baja']);
    expect(cloud.correlativo.deleteMany).toHaveBeenCalledWith({
      where: { id, invoiceOrders: { none: {} } },
    });
    expect(cloud.correlativo.upsert).not.toHaveBeenCalled();
    expect(cloud.syncEntityVersion.upsert).toHaveBeenCalledTimes(1);
  });
});
