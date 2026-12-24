import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PrismaService } from '../prisma/prisma.service';
import { CorrelativosController } from './controllers/correlativos.controller';
import { CORRELATIVOS_REPOSITORY } from './interfaces/correlativos.repository';
import { PrismaCorrelativosRepository } from './repositories/prisma-correlativos.repository';
import { CorrelativosService } from './services/correlativos.service';

type Row = Record<string, any>;

/** Base en memoria con sólo las operaciones que usa el repositorio. */
function createPrisma(rows: Row[]) {
  const matches = (row: Row, where: Row = {}) =>
    Object.entries(where).every(([key, value]) =>
      value && typeof value === 'object' && 'not' in value
        ? row[key] !== value.not
        : row[key] === value,
    );
  return {
    correlativo: {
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
}

describe('Correlativos reservados para emergencias (HTTP)', () => {
  let app: INestApplication;
  let rows: Row[];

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
    const moduleRef = await Test.createTestingModule({
      controllers: [CorrelativosController],
      providers: [
        CorrelativosService,
        { provide: PrismaService, useValue: createPrisma(rows) },
        {
          provide: CORRELATIVOS_REPOSITORY,
          inject: [PrismaService],
          useFactory: (prisma: PrismaService) =>
            new PrismaCorrelativosRepository(prisma),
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
});
