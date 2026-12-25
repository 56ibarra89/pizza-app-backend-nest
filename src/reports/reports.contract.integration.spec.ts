import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { RolesGuard } from '../common/guards/roles.guard';
import { PrismaService } from '../prisma/prisma.service';
import { InvoiceUsageReportService } from './invoice-usage-report.service';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

const invoice = (number: number, data: Record<string, unknown> = {}) => ({
  id: `o${number}`,
  invoiceCorrelativoId: 'r1',
  invoiceResolutionNumber: 'RES-1',
  invoicePrefix: 'A-',
  invoiceIssuedNumber: number,
  invoiceNumber: `DIC26-A-${String(number).padStart(3, '0')}`,
  invoiceIssuedAt: new Date('2026-12-10T18:00:00Z'),
  cancelledAt: null as Date | null,
  ...data,
});

describe('GET /reports/invoice-usage', () => {
  const findMany = jest.fn();
  let user: Record<string, unknown>;
  let app: INestApplication;

  beforeAll(async () => {
    const prisma = {
      $transaction: (work: (tx: unknown) => unknown) =>
        work({ order: { findMany } }),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [ReportsController],
      providers: [
        InvoiceUsageReportService,
        { provide: ReportsService, useValue: {} },
        { provide: PrismaService, useValue: prisma },
        {
          provide: APP_GUARD,
          inject: [Reflector],
          useFactory: (reflector: Reflector) => new RolesGuard(reflector),
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.use((req: Record<string, unknown>, _res: unknown, next: () => void) => {
      req.user = user;
      next();
    });
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });

  beforeEach(() => {
    user = { id: 'u1', role: 'admin', permissions: ['reports.read'] };
    findMany.mockReset().mockResolvedValue([]);
  });

  afterAll(() => app.close());

  const get = (month: string) =>
    request(app.getHttpServer()).get(`/reports/invoice-usage?month=${month}`);

  it('agrupa por serie, separa los saltos y lista las anuladas del mes', async () => {
    const other = {
      invoiceCorrelativoId: 'r2',
      invoiceResolutionNumber: 'RES-2',
      invoicePrefix: 'DIC26-E-',
    };
    findMany
      .mockResolvedValueOnce([
        invoice(1),
        invoice(2),
        invoice(4),
        invoice(5, { ...other, invoiceNumber: 'DIC26-E-5' }),
      ])
      .mockResolvedValueOnce([
        invoice(90, {
          invoiceNumber: 'NOV26-A-090',
          invoiceIssuedAt: new Date('2026-11-30T18:00:00Z'),
          cancelledAt: new Date('2026-12-01T18:00:00Z'),
        }),
      ]);

    const { body } = await get('2026-12').expect(200);

    expect(
      body.ranges.map((row: Record<string, unknown>) => [
        row.resolutionNumber,
        row.series,
        row.firstNumber,
        row.lastNumber,
        row.count,
        row.lastInvoiceNumber,
      ]),
    ).toEqual([
      ['RES-1', 'A-', 1, 2, 2, 'DIC26-A-002'],
      ['RES-1', 'A-', 4, 4, 1, 'DIC26-A-004'],
      ['RES-2', 'E-', 5, 5, 1, 'DIC26-E-5'],
    ]);
    expect(body.voided).toEqual([
      {
        resolutionNumber: 'RES-1',
        series: 'A-',
        number: 90,
        invoiceNumber: 'NOV26-A-090',
        issuedAt: '2026-11-30T18:00:00.000Z',
        voidedAt: '2026-12-01T18:00:00.000Z',
      },
    ]);
  });

  it('usa el mes completo en horario de Managua', async () => {
    await get('2026-12').expect(200);
    const period = {
      gte: new Date('2026-12-01T06:00:00.000Z'),
      lte: new Date('2027-01-01T05:59:59.999Z'),
    };
    expect(findMany.mock.calls[0][0].where.invoiceIssuedAt).toEqual(period);
    expect(findMany.mock.calls[1][0].where).toMatchObject({
      status: 'CANCELLED',
      cancelledAt: period,
    });
  });

  it('une una serie que continúa en el lote siguiente', async () => {
    findMany
      .mockResolvedValueOnce(
        Array.from({ length: 2500 }, (_, index) => invoice(index + 1)),
      )
      .mockResolvedValueOnce([invoice(2501)]);
    const { body } = await get('2026-12').expect(200);
    expect(body.ranges).toHaveLength(1);
    expect(body.ranges[0]).toMatchObject({ lastNumber: 2501, count: 2501 });
    expect(findMany.mock.calls[1][0]).toMatchObject({
      cursor: { id: 'o2500' },
      skip: 1,
    });
  });

  it('rechaza un mes inválido y a quien no puede ver reportes', async () => {
    await get('2026-13').expect(400);
    await get('diciembre').expect(400);
    user = { id: 'u2', role: 'cajero', permissions: ['reports.read'] };
    await get('2026-12').expect(403);
    user = { id: 'u3', role: 'admin', permissions: [] };
    await get('2026-12').expect(403);
    expect(findMany).not.toHaveBeenCalled();
  });
});
