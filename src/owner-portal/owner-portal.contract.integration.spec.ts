import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  INestApplication,
  Injectable,
  Patch,
  Post,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import request from 'supertest';
import {
  AllowInReadOnlyQueryMode,
  IS_PUBLIC_KEY,
  Permissions,
  Public,
  ReadOnlyQueryModeGuard,
  Roles,
  RolesGuard,
  UserRoleDto,
} from '../common';
import type { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import { AppConfigService } from '../app-config/services/app-config.service';
import { OrdersService } from '../orders/services/orders.service';
import { PrismaService } from '../prisma/prisma.service';
import { ReportsService } from '../reports/reports.service';
import { SyncConfigService } from '../sync/services/sync-config.service';
import { SyncStatusService } from '../sync/services/sync-status.service';
import {
  OrderInvoicePdfController,
  OwnerPortalController,
} from './controllers/owner-portal.controller';
import { decodePdfWinAnsiTextLines } from './pdf/invoice-pdf.builder';
import { CapacityTelemetryService } from './services/capacity-telemetry.service';
import { OwnerPortalService } from './services/owner-portal.service';
import { ReplicaRetentionService } from './services/replica-retention.service';

@Injectable()
class HeaderTestAuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | undefined>;
      user?: AuthenticatedUser;
    }>();
    const role = req.headers['x-test-role'] as UserRoleDto | undefined;
    if (!role) {
      throw new UnauthorizedException('Autenticación requerida');
    }
    const rawPerms = req.headers['x-test-permissions'] ?? '';
    req.user = {
      id: req.headers['x-test-user-id'] || 'user-1',
      username: req.headers['x-test-username'] || 'dueno',
      role,
      permissions: rawPerms
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean),
    };
    return true;
  }
}

/**
 * Controladores sintéticos para verificar que ReadOnlyQueryModeGuard bloquea
 * rutas operativas comerciales en modo consulta mientras preserva login y sync.
 */
@Controller('orders')
class OperationalOrdersProbeController {
  @Post()
  @Roles(UserRoleDto.admin, UserRoleDto.cajero)
  @Permissions('orders.manage')
  createOrder(@Body() body: Record<string, unknown>) {
    return { created: true, body };
  }

  @Patch('probe-id/status')
  @Roles(UserRoleDto.admin, UserRoleDto.cajero)
  @Permissions('orders.status')
  updateOrderStatus() {
    return { updated: true };
  }
}

@Controller('auth')
@AllowInReadOnlyQueryMode()
class AllowedAuthProbeController {
  @Public()
  @Post('login')
  login() {
    return { access_token: 'ok-jwt' };
  }
}

@Controller('sync')
class AllowedSyncProbeController {
  @Public()
  @AllowInReadOnlyQueryMode()
  @Post('batches')
  receiveBatch() {
    return { applied: 1 };
  }
}

describe('Owner Portal HTTP Contracts, PDF Auth & Read-Only Query Guard', () => {
  let app: INestApplication;

  const sampleOrder = {
    id: '00000000-0000-4000-8000-000000000777',
    status: 'paid' as const,
    timestamp: new Date('2026-12-07T17:10:00.000Z'),
    paidAt: new Date('2026-12-07T17:15:00.000Z'),
    subTotal: 400,
    discountAmount: 20,
    taxAmount: 57,
    total: 437,
    orderType: 'llevar' as const,
    customerSnapshotName: 'Carlos Pérez',
    customerRuc: 'RUC-PRUEBA-1',
    cashierSnapshotName: 'Caja Central',
    invoice: {
      correlativoId: 'corr-1',
      documentType: 'FACTURA' as const,
      resolutionNumber: 'DGI-2026-01',
      prefix: 'FAC-',
      issuedNumber: 777,
      invoiceNumber: 'FAC-000777',
      issuedAt: new Date('2026-12-07T17:15:00.000Z'),
    },
    items: [
      {
        id: 1,
        productId: 'p-1',
        name: 'Pizza Pepperoni',
        size: 'Mediana',
        price: 400,
        quantity: 1,
        giftQuantity: 0,
        extras: [],
      },
    ],
    payments: [
      {
        id: 1,
        method: 'efectivo' as const,
        methodSnapshotName: 'Efectivo USD',
        currency: 'USD',
        originalAmount: 10,
        exchangeRate: 36.5,
        amount: 365,
        createdAt: new Date('2026-12-07T17:15:00.000Z'),
      },
      {
        id: 2,
        method: 'efectivo' as const,
        methodSnapshotName: 'Efectivo Córdobas',
        currency: 'NIO',
        amount: 72,
        createdAt: new Date('2026-12-07T17:15:00.000Z'),
      },
    ],
  };

  beforeAll(async () => {
    const prismaMock = {
      order: {
        groupBy: jest.fn().mockResolvedValue([
          { status: 'PAID', _count: { _all: 5 } },
          { status: 'CANCELLED', _count: { _all: 1 } },
          { status: 'PREPARING', _count: { _all: 2 } },
        ]),
        count: jest.fn().mockResolvedValue(42),
        findMany: jest.fn().mockResolvedValue([]),
      },
      orderItem: { count: jest.fn().mockResolvedValue(120) },
      payment: { count: jest.fn().mockResolvedValue(50) },
      shift: {
        count: jest.fn().mockResolvedValue(10),
        findMany: jest.fn().mockResolvedValue([]),
      },
      syncOutboxEvent: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
      },
      syncReceipt: { count: jest.fn().mockResolvedValue(85) },
      $queryRaw: jest
        .fn()
        .mockImplementation((strings: TemplateStringsArray) => {
          const sql = strings.join(' ');
          if (sql.includes('pg_database_size')) {
            return Promise.resolve([{ size_bytes: BigInt(24 * 1024 * 1024) }]);
          }
          return Promise.resolve([
            {
              table_name: 'Order',
              table_bytes: BigInt(4 * 1024 * 1024),
              index_bytes: BigInt(2 * 1024 * 1024),
              total_bytes: BigInt(6 * 1024 * 1024),
              estimated_rows: 42,
            },
          ]);
        }),
    };

    const reportsMock = {
      getSalesReport: jest.fn().mockResolvedValue({
        totalSales: 2150,
        cashSales: 1500,
        cardSales: 650,
        appSales: 0,
        paymentBreakdown: [
          {
            id: 'cash-nio',
            name: 'Efectivo',
            type: 'CASH',
            currency: 'NIO',
            amount: 1135,
            originalAmount: 1135,
            transactionCount: 3,
          },
          {
            id: 'cash-usd',
            name: 'Efectivo USD',
            type: 'CASH',
            currency: 'USD',
            amount: 365,
            originalAmount: 10,
            transactionCount: 1,
          },
          {
            id: 'card-nio',
            name: 'POS Tarjeta',
            type: 'CARD_POS',
            currency: 'NIO',
            amount: 650,
            originalAmount: 650,
            transactionCount: 1,
          },
        ],
        totalOrders: 5,
        totalDiscounts: 20,
        discountedOrdersCount: 1,
        topProducts: [],
        salesByTime: [],
        channelsSummary: [],
      }),
    };

    const ordersMock = {
      listHistory: jest.fn().mockResolvedValue({
        items: [sampleOrder],
        total: 1,
        paymentMethodOptions: [{ id: 'cash-nio', name: 'Efectivo' }],
      }),
      getById: jest.fn().mockResolvedValue(sampleOrder),
    };

    const appConfigMock = {
      getByIdOrDefault: jest.fn().mockImplementation((id: string) => {
        if (id === 'empresa_config') {
          return Promise.resolve({
            id,
            data: {
              businessName: 'Pizza To Go Heroku Replica',
              ruc: 'J0000000000001',
              email: 'caja@ejemplo.test',
              address: 'Managua',
              phone: '2222-3333',
            },
          });
        }
        if (id === 'general_config') {
          return Promise.resolve({
            id,
            data: { currencyCode: 'NIO', currencySymbol: 'C$' },
          });
        }
        return Promise.resolve({
          id,
          data: { resolutionNumber: 'DGI-2026-01', startNumber: 1, endNumber: 9999 },
        });
      }),
    };

    const syncStatusMock = {
      getCheckpoints: jest.fn().mockResolvedValue([
        {
          originId: 'local-primary',
          generation: 1,
          contiguousSequence: 125,
          highestSequenceSeen: 125,
          appliedEventsCount: 125,
          supersededEventsCount: 0,
          lastEventTimestamp: new Date(Date.now() - 12_000).toISOString(),
          lastBatchReceivedAt: new Date(Date.now() - 12_000).toISOString(),
          ageSinceLastBatchSeconds: 12,
          freshnessStatus: 'UP_TO_DATE',
          pendingGaps: [],
          lastError: null,
          lastErrorAt: null,
        },
      ]),
    };

    // Independiente del modo de caja de la máquina que ejecuta las pruebas.
    const configEnv: Record<string, string> = {
      SYNC_ROLE: 'receiver',
      POS_OPERATIONAL_MODE: 'read_only_query',
      HEROKU_POSTGRES_MAX_MB: '1024',
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [
        OwnerPortalController,
        OrderInvoicePdfController,
        OperationalOrdersProbeController,
        AllowedAuthProbeController,
        AllowedSyncProbeController,
      ],
      providers: [
        OwnerPortalService,
        CapacityTelemetryService,
        ReplicaRetentionService,
        SyncConfigService,
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) => configEnv[key],
          },
        },
        { provide: PrismaService, useValue: prismaMock },
        { provide: ReportsService, useValue: reportsMock },
        { provide: OrdersService, useValue: ordersMock },
        { provide: AppConfigService, useValue: appConfigMock },
        { provide: SyncStatusService, useValue: syncStatusMock },
        { provide: APP_GUARD, useClass: HeaderTestAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: ReadOnlyQueryModeGuard },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('rechaza accesos sin autenticar (401) o sin el permiso owner.read (403)', async () => {
    await request(app.getHttpServer())
      .get('/owner/overview?startDate=2026-12-07&endDate=2026-12-07')
      .expect(401);

    // Cajero con orders.read e invoices.read pero sin owner.read no puede abrir el portal del dueño ni su PDF
    await request(app.getHttpServer())
      .get('/owner/overview?startDate=2026-12-07&endDate=2026-12-07')
      .set('x-test-role', 'cajero')
      .set('x-test-permissions', 'orders.read,invoices.read')
      .expect(403);

    await request(app.getHttpServer())
      .get('/owner/orders/00000000-0000-4000-8000-000000000777/invoice.pdf')
      .set('x-test-role', 'admin')
      .set('x-test-permissions', 'home.access,reports.read')
      .expect(403);
  });

  it('permite a la cuenta dueno_consulta (solo lectura) consultar resumen por moneda, frescura <= 60s, pedidos y PDF bajo demanda', async () => {
    const ownerHeaders = {
      'x-test-role': 'admin',
      'x-test-permissions': 'home.access,settings.read,owner.read',
    };

    const overviewRes = await request(app.getHttpServer())
      .get(
        '/owner/overview?startDate=2026-12-07&endDate=2026-12-07&timezoneOffsetMinutes=360',
      )
      .set(ownerHeaders)
      .expect(200);

    expect(overviewRes.body.freshness.operationalMode).toBe('read_only_query');
    expect(overviewRes.body.freshness.freshnessStatus).toBe('UP_TO_DATE');
    expect(overviewRes.body.freshness.meetsSixtySecondTarget).toBe(true);
    expect(overviewRes.body.currencyTotals).toEqual([
      {
        currency: 'NIO',
        originalAmount: 1785,
        baseAmountNio: 1785,
        transactionCount: 4,
      },
      {
        currency: 'USD',
        originalAmount: 10,
        baseAmountNio: 365,
        transactionCount: 1,
      },
    ]);
    expect(overviewRes.body.orderStatusCounts).toEqual({
      pending: 0,
      preparing: 2,
      ready: 0,
      delivered: 0,
      paid: 5,
      cancelled: 1,
      total: 8,
    });

    const ordersRes = await request(app.getHttpServer())
      .get(
        '/owner/orders?startDate=2026-12-07&endDate=2026-12-07&page=1&pageSize=15&view=invoices&statuses=paid,cancelled',
      )
      .set(ownerHeaders)
      .expect(200);
    expect(ordersRes.body.total).toBe(1);
    expect(ordersRes.body.items[0].invoice.invoiceNumber).toBe('FAC-000777');

    const capacityRes = await request(app.getHttpServer())
      .get('/owner/capacity')
      .set(ownerHeaders)
      .expect(200);
    expect(capacityRes.body.usedMb).toBe(24);
    expect(capacityRes.body.warningThresholdPercent).toBe(70);
    expect(capacityRes.body.criticalThresholdPercent).toBe(85);
    expect(capacityRes.body.alertLevel).toBe('OK');

    const pdfRes = await request(app.getHttpServer())
      .get('/owner/orders/00000000-0000-4000-8000-000000000777/invoice.pdf')
      .set(ownerHeaders)
      .buffer(true)
      .parse((res, callback) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      })
      .expect(200);

    expect(pdfRes.headers['content-type']).toContain('application/pdf');
    expect(pdfRes.headers['content-disposition']).toContain(
      'factura-FAC-000777.pdf',
    );
    const pdfBuffer = pdfRes.body as Buffer;
    const pdfText = decodePdfWinAnsiTextLines(pdfBuffer).join('\n');
    expect(pdfText).toContain('PIZZA TO GO HEROKU REPLICA');
    expect(pdfText).toContain('RUC: J0000000000001');
    expect(pdfText).toContain('Correo: caja@ejemplo.test');
    expect(pdfText).toContain('RUC del cliente: RUC-PRUEBA-1');
    expect(pdfText).toContain('FACTURA: FAC-000777   |   ESTADO: PAGADA');
    expect(pdfText).toContain('Pizza Pepperoni (Mediana)');
    expect(pdfText).toContain('C$437.00');
    expect(pdfText).toContain(
      'Efectivo USD [USD]: C$365.00 (Original: USD 10.00 @ TC 36.50)',
    );
  });

  it('bloquea escrituras operativas de negocio en Heroku mientras esté en modo consulta, pero permite login, recepción sync y vista previa/poda autorizada', async () => {
    // Incluso un administrador con todos los permisos recibe 403 en rutas operativas mientras Heroku esté en consulta
    const blockedCreate = await request(app.getHttpServer())
      .post('/orders')
      .set('x-test-role', 'admin')
      .set('x-test-permissions', 'orders.manage,orders.finalize')
      .send({ items: [] })
      .expect(403);
    expect(blockedCreate.body.code).toBe('SERVER_IN_READ_ONLY_QUERY_MODE');

    const blockedPatch = await request(app.getHttpServer())
      .patch('/orders/probe-id/status')
      .set('x-test-role', 'cajero')
      .set('x-test-permissions', 'orders.status')
      .send({ status: 'preparing' })
      .expect(403);
    expect(blockedPatch.body.code).toBe('SERVER_IN_READ_ONLY_QUERY_MODE');

    // Login y recepción de lotes sync siguen permitidos en modo consulta
    await request(app.getHttpServer())
      .post('/auth/login')
      .send({})
      .expect(201);

    await request(app.getHttpServer())
      .post('/sync/batches')
      .send({})
      .expect(201);

    // La cuenta dueno_consulta (sin settings.manage) no puede ejecutar poda de retención
    await request(app.getHttpServer())
      .post('/owner/retention/prune')
      .set('x-test-role', 'admin')
      .set('x-test-permissions', 'home.access,settings.read,owner.read')
      .send({ dryRun: true })
      .expect(403);

    // Un administrador técnico con owner.read + settings.manage sí puede ejecutar la poda de la réplica
    const retentionRes = await request(app.getHttpServer())
      .post('/owner/retention/prune')
      .set('x-test-role', 'admin')
      .set(
        'x-test-permissions',
        'home.access,settings.read,settings.manage,owner.read',
      )
      .send({ dryRun: true, retentionMonths: 12 })
      .expect(200);
    expect(retentionRes.body.eligibleNodeForPrune).toBe(true);
    expect(retentionRes.body.dryRun).toBe(true);
  });
});
