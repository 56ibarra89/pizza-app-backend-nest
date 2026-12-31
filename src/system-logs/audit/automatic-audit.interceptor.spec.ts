import { BadRequestException } from '@nestjs/common';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AutomaticAuditInterceptor } from './automatic-audit.interceptor';
import type { AuditSnapshotService } from './audit-snapshot.service';
import type { AuditWriteQueueService } from './audit-write-queue.service';

function createContext(overrides: Record<string, unknown> = {}) {
  const request = {
    method: 'PATCH',
    originalUrl: '/products/product-id',
    headers: { 'x-audit-source': 'interface' },
    params: { id: 'product-id' },
    body: { name: 'Pizza', password: 'no-debe-guardarse' },
    ip: '127.0.0.1',
    socket: {},
    user: { id: 'user-id', username: 'admin', role: 'admin' },
    get: jest.fn().mockReturnValue('jest-agent'),
    ...overrides,
  };
  const response = { statusCode: 200, setHeader: jest.fn() };
  const context = {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as unknown as ExecutionContext;
  return { context, request, response };
}

describe('AutomaticAuditInterceptor', () => {
  const enqueue = jest.fn().mockReturnValue(true);
  const queue = { enqueue } as unknown as AuditWriteQueueService;
  const capture = jest.fn().mockResolvedValue({
    entity: 'order',
    entityId: 'ord-1',
    before: { id: 'ord-1' },
  });
  const productRecord = (name: string, price: number) => ({
    entity: 'product',
    row: {
      id: 'product-id',
      name,
      isActive: true,
      isCombo: false,
      comboPrice: null,
      category: { label: 'Pizzas' },
      prices: [{ size: 'único', price: new Prisma.Decimal(price) }],
      photo: null,
      comboGroups: [],
    },
  });
  const captureCatalog = jest.fn();
  const snapshots = {
    capture,
    captureCatalog,
  } as unknown as AuditSnapshotService;
  const interceptor = new AutomaticAuditInterceptor(queue, snapshots);

  beforeEach(() => {
    jest.clearAllMocks();
    captureCatalog
      .mockReset()
      .mockResolvedValueOnce(productRecord('Pizza anterior', 200))
      .mockResolvedValueOnce(productRecord('Pizza', 250));
  });

  it('registra automáticamente una modificación autenticada y protege secretos', async () => {
    const { context, response } = createContext();
    const next = {
      handle: () => of({ id: 'product-id', name: 'Pizza' }),
    } as CallHandler;

    const result = await lastValueFrom(interceptor.intercept(context, next));

    expect(result).toEqual({ id: 'product-id', name: 'Pizza' });
    expect(response.setHeader).toHaveBeenCalledWith(
      'X-Request-Id',
      expect.any(String),
    );
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'PRODUCTS_UPDATE',
        module: 'products',
        operation: 'UPDATE',
        entityId: 'product-id',
        source: 'INTERFACE',
        success: true,
        before: expect.objectContaining({
          name: 'Pizza anterior',
          prices: [{ size: 'único', price: 200 }],
        }) as unknown,
        details:
          'Pizza anterior · Nombre: Pizza anterior → Pizza · Precio: C$ 200.00 → C$ 250.00',
        user: { id: 'user-id', username: 'admin', role: 'admin' },
        metadata: {
          requestedChanges: { name: 'Pizza', password: '[PROTEGIDO]' },
          changes: [
            { field: 'Nombre', before: 'Pizza anterior', after: 'Pizza' },
            { field: 'Precio', before: 'C$ 200.00', after: 'C$ 250.00' },
          ],
        },
      }),
    );
  });

  it('registra el intento fallido sin ocultar el error original', async () => {
    const { context } = createContext({
      method: 'DELETE',
      originalUrl: '/products/product-id',
    });
    const originalError = new Error('falló la operación');
    const next = {
      handle: () => throwError(() => originalError),
    } as CallHandler;

    await expect(
      lastValueFrom(interceptor.intercept(context, next)),
    ).rejects.toBe(originalError);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'PRODUCTS_DELETE',
        operation: 'DELETE',
        success: false,
      }),
    );
  });

  it('no convierte en error un cambio guardado si falla la comparación', async () => {
    const { context } = createContext();
    captureCatalog
      .mockReset()
      .mockResolvedValueOnce(productRecord('Pizza', 200))
      .mockRejectedValueOnce(new Error('sin conexión'));
    const saved = { id: 'product-id' };

    await expect(
      lastValueFrom(
        interceptor.intercept(context, { handle: () => of(saved) }),
      ),
    ).resolves.toBe(saved);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, details: undefined }),
    );
  });

  it('explica por qué no se guardó un cambio rechazado', async () => {
    const { context } = createContext();
    const error = new BadRequestException(['El precio no es válido']);

    await expect(
      lastValueFrom(
        interceptor.intercept(context, {
          handle: () => throwError(() => error),
        }),
      ),
    ).rejects.toBe(error);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        details: 'Pizza anterior · No se guardó: El precio no es válido',
      }),
    );
  });

  it('identifica el extra creado y no su categoría', async () => {
    const { context } = createContext({
      method: 'POST',
      originalUrl: '/products/categories/cat-1/extras',
      params: { id: 'cat-1' },
    });
    captureCatalog.mockReset().mockResolvedValueOnce(undefined);

    await lastValueFrom(
      interceptor.intercept(context, { handle: () => of({ id: 'extra-1' }) }),
    );
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: 'category-extra',
        entityId: 'extra-1',
      }),
    );
  });

  it('no duplica el endpoint que escribe eventos manuales', async () => {
    const { context } = createContext({
      method: 'POST',
      originalUrl: '/system-logs',
    });
    const next = { handle: () => of({ id: 10 }) } as CallHandler;

    await lastValueFrom(interceptor.intercept(context, next));

    expect(enqueue).not.toHaveBeenCalled();
  });

  it('resume avances de cocina y compara los importes como números', async () => {
    const { context } = createContext({
      originalUrl: '/orders/ord-1/status',
      params: { id: 'ord-1' },
      body: { status: 'ready', itemId: 12, kitchenId: 'kitchen-a' },
    });
    capture.mockResolvedValueOnce({
      entity: 'order',
      entityId: 'ord-1',
      before: {
        id: 'ord-1',
        total: new Prisma.Decimal('120.50'),
        status: 'PREPARING',
        customerAddress: 'Dirección',
      },
    });
    const response = {
      id: 'ord-1',
      total: 120.5,
      status: 'ready',
      customerAddress: 'Dirección',
      payments: [],
      items: [
        {
          id: 12,
          kitchenStatus: 'preparing',
          isSentToKitchen: true,
          sentAt: 123,
          extras: [{ name: 'Queso' }],
          comboSelections: [
            {
              groupId: 'main',
              productId: 'pizza',
              kitchenId: 'kitchen-a',
              kitchenStatus: 'ready',
              extraPrice: 20,
            },
            {
              groupId: 'side',
              productId: 'papas',
              kitchenId: 'kitchen-b',
              kitchenStatus: 'preparing',
            },
          ],
        },
        { id: 13, kitchenStatus: 'preparing' },
      ],
    };
    await expect(
      lastValueFrom(
        interceptor.intercept(context, { handle: () => of(response) }),
      ),
    ).resolves.toEqual(response);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        before: { id: 'ord-1', total: 120.5, status: 'preparing' },
        after: {
          id: 'ord-1',
          total: 120.5,
          status: 'ready',
          items: [
            {
              id: 12,
              kitchenStatus: 'preparing',
              isSentToKitchen: true,
              sentAt: 123,
              comboSelections: [
                {
                  groupId: 'main',
                  productId: 'pizza',
                  kitchenId: 'kitchen-a',
                  kitchenStatus: 'ready',
                },
              ],
            },
          ],
        },
        metadata: {
          requestedChanges: {
            status: 'ready',
            itemId: 12,
            kitchenId: 'kitchen-a',
          },
        },
      }),
    );
  });

  it('conserva la evidencia de pago y de factura al marcar una orden cobrada', async () => {
    const body = { status: 'paid' };
    const { context } = createContext({
      originalUrl: '/orders/ord-1/status',
      params: { id: 'ord-1' },
      body,
    });
    const paid = {
      id: 'ord-1',
      total: 365,
      status: 'paid',
      invoice: { invoiceNumber: 'F-123' },
      payments: [
        {
          currency: 'USD',
          originalAmount: 10,
          exchangeRate: 36.5,
          amount: 365,
        },
      ],
    };
    await lastValueFrom(
      interceptor.intercept(context, { handle: () => of(paid) }),
    );
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        after: paid,
        metadata: { requestedChanges: body },
      }),
    );
  });
});
