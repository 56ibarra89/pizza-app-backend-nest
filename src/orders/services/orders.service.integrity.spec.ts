import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import {
  CertificadoStatus,
  CorrelativoStatus,
  DocumentType,
  Prisma,
  ShiftStatus,
} from '@prisma/client';
import { PrismaCashExpensesRepository } from '../../cash-expenses/repositories/prisma-cash-expenses.repository';
import { PrismaCorrelativosRepository } from '../../correlativos/repositories/prisma-correlativos.repository';
import { UserRoleDto } from '../../common';
import { OrderStatusDto } from '../dto/order-status.dto';
import { KitchenStatusDto } from '../dto/kitchen-status.dto';
import { KitchenModifierKindDto, type CartItemDto } from '../dto/cart-item.dto';
import { OrderTypeDto } from '../dto/order-type.dto';
import { PaymentMethodDto } from '../dto/payment-method.dto';
import type { OrderEntity } from '../entities/order.entity';

type OrderCartItemEntity = OrderEntity['items'][number];
import { PrismaOrdersRepository } from '../repositories/prisma-orders.repository';
import { InvoiceIssuingService } from './invoice-issuing.service';
import { OrderPricingService } from './order-pricing.service';
import { OrdersService } from './orders.service';
import { assertPaymentsMatchTotal } from '../validators/order-payments.validator';

describe('Phase 1 critical integrity safeguards (H01 & H02)', () => {
  describe('H01 — Certificate and gift quantity validation', () => {
    function createPricingService() {
      const productsService = {
        getProductById: jest.fn().mockResolvedValue({
          id: 'prod-1',
          name: 'Pizza Margarita',
          categoryId: 'cat-1',
          isCombo: false,
          prices: [{ size: 'mediana', price: 100 }],
          extras: [],
        }),
      };
      const appConfigService = {
        getByIdOrDefault: jest.fn().mockImplementation((key: string) =>
          key === 'packaging_sizes'
            ? Promise.resolve({ data: { sizes: [] } })
            : Promise.resolve({
                data: { isExonerated: false, taxes: [{ percentage: 15 }] },
              }),
        ),
      };
      return new OrderPricingService(
        productsService as never,
        appConfigService as never,
        {} as never,
        {} as never,
        {} as never,
      );
    }

    it('rechaza ítems de pago parcial externos y empaque sin tarifa configurada', async () => {
      const service = new OrdersService(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      await expect(
        service.create({
          items: [
            {
              name: 'Pago parcial (Mesa)',
              price: -100,
              size: 'único',
              quantity: 1,
              extras: [],
            },
          ],
          total: -100,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      const pricing = createPricingService();
      await expect(
        pricing.calculateWithPrices([
          {
            name: 'Empaque pequeño',
            price: 0.01,
            size: 'único',
            quantity: 1,
            giftQuantity: 0,
            extras: [],
          },
        ]),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a gifted item with an empty "Vale:" note in OrderPricingService.calculateWithPrices', async () => {
      const pricing = createPricingService();

      await expect(
        pricing.calculateWithPrices([
          {
            productId: 'prod-1',
            name: 'Pizza Margarita',
            price: 100,
            size: 'mediana',
            quantity: 1,
            giftQuantity: 1,
            note: 'Vale:   ',
            extras: [],
          },
        ]),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects negative or excessive giftQuantity in OrderPricingService.calculateWithPrices', async () => {
      const pricing = createPricingService();

      await expect(
        pricing.calculateWithPrices([
          {
            productId: 'prod-1',
            name: 'Pizza Margarita',
            price: 100,
            size: 'mediana',
            quantity: 1,
            giftQuantity: 2,
            note: 'Vale: CERT-01',
            extras: [],
          },
        ]),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects empty "Vale:" notes in OrdersService.extractCertificateSerials', () => {
      const service = new OrdersService(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      const extract = (
        service as unknown as {
          extractCertificateSerials: (items: OrderEntity['items']) => string[];
        }
      ).extractCertificateSerials.bind(service);

      expect(() =>
        extract([
          {
            productId: 'prod-1',
            name: 'Pizza Margarita',
            price: 100,
            size: 'mediana',
            quantity: 1,
            giftQuantity: 1,
            note: 'Vale:',
            extras: [],
          },
        ]),
      ).toThrow(BadRequestException);

      expect(
        extract([
          {
            productId: 'prod-1',
            name: 'Pizza Margarita',
            price: 100,
            size: 'mediana',
            quantity: 1,
            giftQuantity: 1,
            note: 'Vale: cert-100 ',
            extras: [],
          },
        ]),
      ).toEqual(['CERT-100']);
    });

    it('validates product and quantity correspondence in assertPendingBenefitsAvailable', async () => {
      const prisma = {
        certificado: {
          findMany: jest.fn().mockResolvedValue([
            {
              serial: 'CERT-100',
              status: CertificadoStatus.DISPONIBLE,
              amount: null,
              items: [{ productId: 'prod-1', quantity: 1 }],
            },
          ]),
        },
        order: {
          findMany: jest.fn().mockResolvedValue([]),
        },
      };
      const service = new OrdersService(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        prisma as never,
      );
      const assertBenefits = (
        service as unknown as {
          assertPendingBenefitsAvailable: (params: {
            certificateSerials: readonly string[];
            items?: OrderEntity['items'];
          }) => Promise<void>;
        }
      ).assertPendingBenefitsAvailable.bind(service);

      await expect(
        assertBenefits({
          certificateSerials: ['CERT-100'],
          items: [
            {
              productId: 'prod-1',
              name: 'Pizza Margarita',
              price: 100,
              size: 'mediana',
              quantity: 2,
              giftQuantity: 2,
              note: 'Vale: CERT-100',
              extras: [],
            },
          ],
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects uncertified gifted items in InvoiceIssuingService even when dto.certificateSerials is empty', async () => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValueOnce([{ id: 'order-1' }]),
        order: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'order-1',
            status: 'PENDING',
            cashierId: 'cashier-1',
            cashierSnapshotName: 'Caja',
            shiftId: 'shift-1',
            invoiceNumber: 'FAC-1',
            pendingCertificateSerials: null,
          }),
          update: jest.fn(),
        },
        shift: { findFirst: jest.fn().mockResolvedValue({ id: 'shift-1' }) },
        orderItem: {
          findMany: jest.fn().mockResolvedValue([
            {
              productId: 'prod-1',
              name: 'Pizza Margarita',
              note: 'Vale: ',
              giftQuantity: 1,
              giftReason: null,
              price: new Prisma.Decimal(100),
            },
          ]),
        },
      };

      await expect(
        new InvoiceIssuingService().issue(tx as never, {
          orderId: 'order-1',
          dto: {},
          totals: { subTotal: 0, discountAmount: 0, taxAmount: 0, total: 0 },
          promotion: { source: 'none' },
        }),
      ).rejects.toThrow(BadRequestException);
      expect(tx.order.update).not.toHaveBeenCalled();
    });
  });

  describe('H02 — Commercial immutability of paid and cancelled orders', () => {
    const paidOrder: OrderEntity = {
      id: 'order-paid-1',
      status: OrderStatusDto.paid,
      total: 115,
      subTotal: 100,
      discountAmount: 0,
      taxAmount: 15,
      timestamp: new Date('2026-10-24T12:00:00.000Z'),
      updatedAt: new Date('2026-10-24T12:00:00.000Z'),
      payments: [],
      items: [
        {
          id: 10,
          productId: 'prod-1',
          name: 'Pizza Margarita',
          price: 100,
          size: 'mediana',
          quantity: 1,
          giftQuantity: 0,
          extras: [],
          isSentToKitchen: false,
        },
      ],
    };

    function toCartItemDto(item: OrderCartItemEntity): CartItemDto {
      return {
        ...item,
        kitchenModifiers: item.kitchenModifiers?.map((mod) => ({
          ...mod,
          kind: mod.kind as KitchenModifierKindDto,
        })),
      };
    }

    function createOrdersServiceForOrder(order: OrderEntity) {
      const tx = { $queryRaw: jest.fn().mockResolvedValue([{ id: order.id }]) };
      const prisma = {
        $transaction: jest.fn(
          (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
        ),
      };
      const repo = {
        findById: jest.fn().mockResolvedValue(order),
        update: jest
          .fn()
          .mockImplementation((_id: string, data: { items: unknown }) =>
            Promise.resolve({ ...order, items: data.items }),
          ),
      };
      const service = new OrdersService(
        repo as never,
        { emit: jest.fn() } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        prisma as never,
      );
      return { service, repo, prisma, tx };
    }

    it('rejects emptying items on a paid order (items: [])', async () => {
      const { service, repo } = createOrdersServiceForOrder(paidOrder);

      await expect(
        service.updateItems(paidOrder.id, {
          items: [],
          total: 0,
          expectedUpdatedAt: paidOrder.updatedAt!.toISOString(),
        }),
      ).rejects.toThrow(
        'No se puede modificar el contenido comercial de una orden facturada.',
      );
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('rejects adding, removing, or changing quantities/products on a paid order', async () => {
      const { service, repo } = createOrdersServiceForOrder(paidOrder);

      await expect(
        service.updateItems(paidOrder.id, {
          expectedUpdatedAt: paidOrder.updatedAt!.toISOString(),
          items: [
            {
              ...toCartItemDto(paidOrder.items[0]),
              quantity: 2,
            },
          ],
          total: paidOrder.total,
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.updateItems(paidOrder.id, {
          expectedUpdatedAt: paidOrder.updatedAt!.toISOString(),
          items: [
            toCartItemDto(paidOrder.items[0]),
            {
              productId: 'prod-2',
              name: 'Refresco',
              price: 30,
              size: 'único',
              quantity: 1,
              extras: [],
            },
          ],
          total: paidOrder.total,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('rejects any item update on a cancelled order', async () => {
      const { service, repo } = createOrdersServiceForOrder({
        ...paidOrder,
        status: OrderStatusDto.cancelled,
      });

      await expect(
        service.updateItems(paidOrder.id, {
          items: paidOrder.items.map(toCartItemDto),
          total: paidOrder.total,
        }),
      ).rejects.toThrow(
        'No se pueden modificar los productos de una orden anulada.',
      );
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('allows operational kitchen state updates on a paid order while preserving commercial fields', async () => {
      const { service, repo, prisma, tx } =
        createOrdersServiceForOrder(paidOrder);

      const result = await service.updateItems(paidOrder.id, {
        expectedUpdatedAt: paidOrder.updatedAt!.toISOString(),
        isSentToKitchen: true,
        items: [
          {
            ...toCartItemDto(paidOrder.items[0]),
            price: 999, // attempted price tampering must be ignored because commercial fields come from prev
            isSentToKitchen: true,
            sentAt: 1700000000000,
          },
        ],
        total: paidOrder.total,
      });

      expect(repo.update).toHaveBeenCalledTimes(1);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(repo.findById).toHaveBeenCalledWith(paidOrder.id, tx);
      expect(repo.update).toHaveBeenCalledWith(
        paidOrder.id,
        expect.any(Object),
        tx,
      );
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        id: 10,
        productId: 'prod-1',
        name: 'Pizza Margarita',
        price: 100,
        quantity: 1,
        isSentToKitchen: true,
        sentAt: 1700000000000,
      });
    });

    it('rejects a stale paid-order update after acquiring the row lock', async () => {
      const initial = {
        ...paidOrder,
        updatedAt: new Date('2026-11-11T12:00:00Z'),
      };
      const { service, repo, tx } = createOrdersServiceForOrder(initial);
      repo.findById.mockResolvedValueOnce(initial).mockResolvedValueOnce({
        ...initial,
        updatedAt: new Date('2026-11-11T12:00:01Z'),
      });

      await expect(
        service.updateItems(initial.id, {
          items: initial.items.map(toCartItemDto),
          total: initial.total,
          expectedUpdatedAt: initial.updatedAt.toISOString(),
        }),
      ).rejects.toThrow(ConflictException);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('rejects a paid-order update based on an older client snapshot', async () => {
      const current = {
        ...paidOrder,
        updatedAt: new Date('2026-11-11T12:00:01Z'),
        items: [
          { ...paidOrder.items[0], kitchenStatus: KitchenStatusDto.ready },
        ],
      };
      const { service, repo, tx } = createOrdersServiceForOrder(current);

      await expect(
        service.updateItems(current.id, {
          items: [
            {
              ...toCartItemDto(paidOrder.items[0]),
              kitchenStatus: KitchenStatusDto.pending,
            },
          ],
          total: current.total,
          expectedUpdatedAt: '2026-11-11T12:00:00.000Z',
        }),
      ).rejects.toThrow(ConflictException);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('requires a client version before changing a paid order', async () => {
      const { service, repo } = createOrdersServiceForOrder(paidOrder);

      await expect(
        service.updateItems(paidOrder.id, {
          items: paidOrder.items.map(toCartItemDto),
          total: paidOrder.total,
        }),
      ).rejects.toThrow(ConflictException);
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('prevents deleteMany and create in PrismaOrdersRepository.update when status is paid', async () => {
      let capturedUpdateArgs: { data?: { items?: Record<string, unknown> } } =
        {};
      const prisma = {
        orderItem: {
          findMany: jest.fn().mockResolvedValue([{ id: 10, extras: [] }]),
        },
        order: {
          update: jest
            .fn()
            .mockImplementation((args: typeof capturedUpdateArgs) => {
              capturedUpdateArgs = args;
              return Promise.resolve({
                id: paidOrder.id,
                status: 'PAID',
                total: new Prisma.Decimal(115),
                subTotal: new Prisma.Decimal(100),
                discountAmount: new Prisma.Decimal(0),
                taxAmount: new Prisma.Decimal(15),
                timestamp: paidOrder.timestamp,
                updatedAt: paidOrder.timestamp,
                isSentToKitchen: true,
                payments: [],
                items: [],
                linkedTables: [],
              });
            }),
        },
      };
      const repository = new PrismaOrdersRepository(prisma as never);

      await repository.update(paidOrder.id, {
        status: OrderStatusDto.paid,
        items: paidOrder.items,
      });

      expect(capturedUpdateArgs.data?.items).toBeDefined();
      expect(capturedUpdateArgs.data?.items).not.toHaveProperty('deleteMany');
      expect(capturedUpdateArgs.data?.items).not.toHaveProperty('create');
      expect(capturedUpdateArgs.data?.items).toHaveProperty('update');
    });
  });

  describe('H07 & H08 — Order finalization permission and resource-level authorization', () => {
    const baseDeliveryOrder: OrderEntity = {
      id: 'order-del-1',
      status: OrderStatusDto.ready,
      orderType: OrderTypeDto.delivery,
      driverId: 'driver-assigned',
      total: 115,
      subTotal: 100,
      discountAmount: 0,
      taxAmount: 15,
      timestamp: new Date('2026-10-24T12:00:00.000Z'),
      payments: [
        {
          id: 1,
          method: PaymentMethodDto.EFECTIVO,
          amount: 115,
          createdAt: new Date('2026-10-24T12:00:00.000Z'),
        },
      ],
      items: [
        {
          id: 1,
          productId: 'prod-1',
          name: 'Pizza Margarita',
          price: 100,
          size: 'mediana',
          quantity: 1,
          giftQuantity: 0,
          kitchenId: 'kitchen-horno',
          isSentToKitchen: true,
          kitchenStatus: KitchenStatusDto.ready,
          extras: [],
        },
      ],
    };

    it('rejects creating an immediately paid order when user lacks orders.finalize (H07)', async () => {
      const repo = { create: jest.fn() };
      const prisma = {
        appConfig: {
          findUnique: jest
            .fn()
            .mockImplementation(({ where }: { where: { id: string } }) =>
              Promise.resolve(
                where.id === 'payment_methods'
                  ? {
                      data: {
                        methods: [
                          {
                            id: 'cash-nio',
                            name: 'Efectivo',
                            type: 'CASH',
                            currency: 'NIO',
                            requiresReference: false,
                            commissionRate: 0,
                            isActive: true,
                          },
                          {
                            id: 'card-generic',
                            name: 'Tarjeta',
                            type: 'CARD_POS',
                            currency: 'NIO',
                            requiresReference: true,
                            commissionRate: 0,
                            isActive: true,
                          },
                        ],
                      },
                    }
                  : where.id === 'void_waste_policies'
                    ? {
                        data: {
                          reasons: [
                            {
                              id: 'error-comanda-mesero',
                              label: 'Error de comanda',
                              category: 'SERVICE',
                              isActive: true,
                              countsAsWaste: false,
                              requiresSupervisor: false,
                            },
                          ],
                        },
                      }
                    : null,
              ),
            ),
        },
      };
      const service = new OrdersService(
        repo as never,
        { emit: jest.fn() } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        prisma as never,
      );

      await expect(
        service.create(
          {
            items: baseDeliveryOrder.items.map((item) => ({
              ...item,
              kitchenModifiers: undefined,
            })),
            payments: [{ method: PaymentMethodDto.EFECTIVO, amount: 115 }],
            total: 115,
          },
          {
            id: 'user-mesero',
            username: 'mesero1',
            role: UserRoleDto.mesero,
            permissions: ['orders.manage'],
          },
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(repo.create).not.toHaveBeenCalled();
    });

    it('rejects transitioning an order to paid via updateStatus when user lacks orders.finalize (H07)', async () => {
      const repo = {
        findById: jest.fn().mockResolvedValue({
          ...baseDeliveryOrder,
          orderType: OrderTypeDto.local,
        }),
      };
      const service = new OrdersService(
        repo as never,
        { emit: jest.fn() } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );

      await expect(
        service.updateStatus(
          baseDeliveryOrder.id,
          { status: OrderStatusDto.paid },
          {
            id: 'user-mesero',
            username: 'mesero1',
            role: UserRoleDto.mesero,
            permissions: ['orders.status'],
          },
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects motorizado finalizing, updating, or starting delivery on unassigned or other driver orders (H08)', async () => {
      const repo = {
        findById: jest.fn().mockResolvedValue({
          ...baseDeliveryOrder,
          driverId: undefined,
        }),
        update: jest.fn(),
      };
      const service = new OrdersService(
        repo as never,
        { emit: jest.fn() } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {
          $transaction: jest.fn(async (fn) =>
            fn({
              $queryRaw: jest
                .fn()
                .mockResolvedValue([{ id: baseDeliveryOrder.id }]),
            }),
          ),
        } as never,
      );
      const motorizadoUser = {
        id: 'driver-other',
        username: 'moto2',
        role: UserRoleDto.motorizado,
        permissions: ['delivery.read', 'orders.status', 'orders.finalize'],
      };

      await expect(
        service.startDelivery(baseDeliveryOrder.id, motorizadoUser),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        service.updateStatus(
          baseDeliveryOrder.id,
          { status: OrderStatusDto.delivered },
          motorizadoUser,
        ),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        service.finalize(
          baseDeliveryOrder.id,
          { payments: baseDeliveryOrder.payments },
          motorizadoUser,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects cocinero updating status on an order with no items in their assigned kitchen (H08)', async () => {
      const repo = {
        findById: jest.fn().mockResolvedValue(baseDeliveryOrder),
        updateItemsKitchenStatus: jest.fn(),
      };
      const kitchens = {
        getAssignedKitchenIdForDate: jest
          .fn()
          .mockResolvedValue('kitchen-bebidas'),
      };
      const service = new OrdersService(
        repo as never,
        { emit: jest.fn() } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        kitchens as never,
        {} as never,
      );

      await expect(
        service.updateStatus(
          baseDeliveryOrder.id,
          {
            status: OrderStatusDto.preparing,
            sentAt: 1700000000000,
            kitchenId: 'kitchen-bebidas',
          },
          {
            id: 'cook-1',
            username: 'cocinero1',
            role: UserRoleDto.cocinero,
            permissions: ['orders.status'],
          },
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(repo.updateItemsKitchenStatus).not.toHaveBeenCalled();
    });
  });

  describe('Phase 3 — Monetary and concurrency guarantees (H04, H05, H06, H15, H24, H28)', () => {
    it('rejects concurrent edit vs finalization when updatedAt or status changed under row lock (H04)', async () => {
      const staleTime = new Date('2026-10-24T12:00:00.000Z');
      const newerTime = new Date('2026-10-24T12:01:00.000Z');

      await expect(
        new InvoiceIssuingService().issue(
          {
            $queryRaw: jest
              .fn()
              .mockResolvedValue([{ id: 'order-1', updatedAt: newerTime }]),
          } as never,
          {
            orderId: 'order-1',
            dto: {},
            totals: {
              subTotal: 100,
              discountAmount: 0,
              taxAmount: 15,
              total: 115,
            },
            expectedUpdatedAt: staleTime,
            promotion: { source: 'none' },
          },
        ),
      ).rejects.toThrow(ConflictException);

      const repo = {
        findById: jest.fn().mockResolvedValue({
          id: 'order-1',
          status: OrderStatusDto.pending,
          updatedAt: staleTime,
          total: 115,
          timestamp: staleTime,
          payments: [],
          items: [
            {
              id: 1,
              productId: 'prod-1',
              name: 'Pizza Margarita',
              price: 100,
              size: 'mediana',
              quantity: 1,
              giftQuantity: 0,
              extras: [],
            },
          ],
        }),
        update: jest.fn(),
      };
      const pricing = {
        normalizeComboItems: jest.fn((items: unknown) =>
          Promise.resolve(items),
        ),
        resolvePromotion: jest.fn().mockResolvedValue({ source: 'none' }),
        calculateWithPrices: jest.fn((items: unknown) =>
          Promise.resolve({
            items,
            totals: {
              subTotal: 100,
              discountAmount: 0,
              taxAmount: 15,
              total: 115,
            },
          }),
        ),
      };
      const prisma = {
        $transaction: jest.fn((cb: (tx: unknown) => unknown) =>
          cb({
            $queryRaw: jest
              .fn()
              .mockResolvedValue([
                { id: 'order-1', status: 'PAID', updatedAt: newerTime },
              ]),
          }),
        ),
      };
      const service = new OrdersService(
        repo as never,
        { emit: jest.fn() } as never,
        pricing as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        prisma as never,
      );

      await expect(
        service.updateItems('order-1', {
          items: [
            {
              id: 1,
              productId: 'prod-1',
              name: 'Pizza Margarita',
              price: 100,
              size: 'mediana',
              quantity: 1,
              extras: [],
            },
          ],
          total: 100,
        }),
      ).rejects.toThrow(ConflictException);
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('locks the shift row and rejects expenses if the shift closed or exceeded unauthenticated limit concurrently (H05)', async () => {
      const closedShiftPrisma = {
        $transaction: jest.fn((cb: (tx: unknown) => unknown) =>
          cb({
            $queryRaw: jest
              .fn()
              .mockResolvedValue([
                { id: 'shift-1', status: ShiftStatus.CLOSED },
              ]),
            cashExpense: { create: jest.fn() },
          }),
        ),
      };
      const closedRepo = new PrismaCashExpensesRepository(
        closedShiftPrisma as never,
      );

      await expect(
        closedRepo.create({
          shiftId: 'shift-1',
          amount: 100,
          category: 'INSUMOS' as never,
          reason: 'Compra hielo',
          cashierSnapshotName: 'caja1',
        }),
      ).rejects.toThrow(BadRequestException);

      const exceededLimitPrisma = {
        $transaction: jest.fn((cb: (tx: unknown) => unknown) =>
          cb({
            $queryRaw: jest
              .fn()
              .mockResolvedValue([{ id: 'shift-1', status: ShiftStatus.OPEN }]),
            cashExpense: {
              aggregate: jest.fn().mockResolvedValue({
                _sum: { amount: new Prisma.Decimal(1450) },
              }),
              create: jest.fn(),
            },
          }),
        ),
      };
      const exceededRepo = new PrismaCashExpensesRepository(
        exceededLimitPrisma as never,
      );

      await expect(
        exceededRepo.create({
          shiftId: 'shift-1',
          amount: 100,
          category: 'INSUMOS' as never,
          reason: 'Compra hielo',
          cashierSnapshotName: 'caja1',
          maxShiftTotalWithoutAuth: 1500,
          hasAuthorization: false,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects expired correlativos and uses configured startNumber when auto-creating or consuming (H06)', async () => {
      const pastDate = new Date('2025-01-01T00:00:00.000Z');
      const txExpired = {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([{ id: 'order-1' }])
          .mockResolvedValueOnce([{ id: 'corr-expired' }]),
        order: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'order-1',
            status: 'PENDING',
            cashierId: 'c-1',
            cashierSnapshotName: 'Caja',
            invoiceNumber: null,
            pendingCertificateSerials: null,
          }),
          update: jest.fn(),
        },
        shift: { findFirst: jest.fn().mockResolvedValue({ id: 'shift-1' }) },
        correlativo: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'corr-expired',
            prefix: 'F-',
            startNumber: 100,
            currentNumber: 100,
            endNumber: 999,
            expirationDate: pastDate,
            status: CorrelativoStatus.ACTIVO,
            resolutionNumber: 'RES-1',
          }),
          update: jest.fn().mockResolvedValue({}),
        },
      };

      await expect(
        new InvoiceIssuingService().issue(txExpired as never, {
          orderId: 'order-1',
          dto: {},
          totals: {
            subTotal: 100,
            discountAmount: 0,
            taxAmount: 15,
            total: 115,
          },
          promotion: { source: 'none' },
        }),
      ).rejects.toThrow('El correlativo está VENCIDO');
      expect(txExpired.correlativo.update).toHaveBeenCalledWith({
        where: { id: 'corr-expired' },
        data: { status: CorrelativoStatus.VENCIDO },
      });

      const corrRepo = new PrismaCorrelativosRepository({
        $transaction: jest.fn((cb: (tx: unknown) => unknown) =>
          cb({
            $queryRaw: jest.fn().mockResolvedValue([{ id: 'corr-1' }]),
            correlativo: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'corr-1',
                documentType: DocumentType.FACTURA,
                resolutionNumber: 'RES-2',
                prefix: 'F-',
                startNumber: 500,
                endNumber: 1000,
                currentNumber: 1,
                issueDate: new Date(),
                expirationDate: new Date(Date.now() + 86_400_000),
                status: CorrelativoStatus.ACTIVO,
              }),
              update: jest.fn(),
            },
          }),
        ),
      } as never);

      await expect(corrRepo.consumeNext(DocumentType.FACTURA)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('resuelve efectivo USD con tasa y multimoneda guardadas', async () => {
      const prisma = {
        appConfig: {
          findUnique: jest
            .fn()
            .mockImplementation(({ where }: { where: { id: string } }) =>
              Promise.resolve(
                where.id === 'general_config'
                  ? {
                      data: {
                        enableSecondaryCurrency: true,
                        secondaryCurrencyCode: 'USD',
                        exchangeRate: 36.5,
                      },
                    }
                  : null,
              ),
            ),
        },
      };
      const service = new OrdersService(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        prisma as never,
      );
      const resolve = (
        service as unknown as {
          resolvePayments: (payments: unknown[]) => Promise<unknown>;
        }
      ).resolvePayments.bind(service);
      await expect(
        resolve([
          {
            method: PaymentMethodDto.EFECTIVO,
            methodConfigId: 'cash-usd',
            amount: 365,
            originalAmount: 10,
            exchangeRate: 36.5,
          },
        ]),
      ).resolves.toEqual([
        expect.objectContaining({
          currency: 'USD',
          originalAmount: 10,
          amount: 365,
          exchangeRate: 36.5,
        }),
      ]);
    });

    it('rejects inconsistent originalAmount/exchangeRate and prevents altering non-cash payments in split reconciliation (H15)', async () => {
      const prisma = {
        appConfig: {
          findUnique: jest
            .fn()
            .mockImplementation(({ where }: { where: { id: string } }) =>
              Promise.resolve(
                where.id === 'payment_methods'
                  ? {
                      data: {
                        methods: [
                          {
                            id: 'cash-nio',
                            name: 'Efectivo',
                            type: 'CASH',
                            currency: 'NIO',
                            requiresReference: false,
                            commissionRate: 0,
                            isActive: true,
                          },
                          {
                            id: 'card-generic',
                            name: 'Tarjeta',
                            type: 'CARD_POS',
                            currency: 'NIO',
                            requiresReference: true,
                            commissionRate: 0,
                            isActive: true,
                          },
                        ],
                      },
                    }
                  : where.id === 'void_waste_policies'
                    ? {
                        data: {
                          reasons: [
                            {
                              id: 'error-comanda-mesero',
                              label: 'Error de comanda',
                              category: 'SERVICE',
                              isActive: true,
                              countsAsWaste: false,
                              requiresSupervisor: false,
                            },
                          ],
                        },
                      }
                    : null,
              ),
            ),
        },
      };
      const service = new OrdersService(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        prisma as never,
      );
      const resolvePayments = (
        service as unknown as {
          resolvePayments: (
            payments: Array<Record<string, unknown>>,
          ) => Promise<unknown>;
        }
      ).resolvePayments.bind(service);

      await expect(
        resolvePayments([
          {
            method: PaymentMethodDto.TARJETA,
            reference: 'AUTH1234',
            amount: 101,
            originalAmount: 100,
          },
        ]),
      ).rejects.toThrow(BadRequestException);

      const reconcileSplitPayments = (
        service as unknown as {
          reconcileSplitPayments: (
            payments: Array<{
              method: PaymentMethodDto;
              amount: number;
              originalAmount?: number;
            }>,
            targetTotal: number,
            clientTotal?: number,
          ) => Array<{
            method: PaymentMethodDto;
            amount: number;
            originalAmount?: number;
          }>;
        }
      ).reconcileSplitPayments.bind(service);

      // Card payment is never altered even for a 0.01 difference, and >0.01 is never altered even for cash
      expect(
        reconcileSplitPayments(
          [
            {
              method: PaymentMethodDto.TARJETA,
              amount: 100,
              originalAmount: 100,
            },
          ],
          100.01,
          100,
        ),
      ).toEqual([
        { method: PaymentMethodDto.TARJETA, amount: 100, originalAmount: 100 },
      ]);

      expect(
        reconcileSplitPayments(
          [
            {
              method: PaymentMethodDto.EFECTIVO,
              amount: 100,
              originalAmount: 100,
            },
          ],
          100.5,
          100,
        ),
      ).toEqual([
        { method: PaymentMethodDto.EFECTIVO, amount: 100, originalAmount: 100 },
      ]);
    });

    it('preserves persisted item snapshot prices during finalization even if catalog prices change later (H28)', async () => {
      const productsService = {
        getProductById: jest.fn().mockResolvedValue({
          id: 'prod-1',
          name: 'Pizza Margarita',
          categoryId: 'cat-1',
          isCombo: false,
          prices: [{ size: 'mediana', price: 140 }], // catalog price increased from 100 to 140
          extras: [],
        }),
      };
      const appConfigService = {
        getByIdOrDefault: jest.fn().mockImplementation((key: string) =>
          key === 'packaging_sizes'
            ? Promise.resolve({ data: { sizes: [] } })
            : Promise.resolve({
                data: { isExonerated: false, taxes: [{ percentage: 15 }] },
              }),
        ),
      };
      const pricing = new OrderPricingService(
        productsService as never,
        appConfigService as never,
        {} as never,
        {} as never,
        {} as never,
      );

      const snapshotResult = await pricing.calculateWithPrices(
        [
          {
            id: 55,
            productId: 'prod-1',
            name: 'Pizza Margarita',
            price: 100,
            size: 'mediana',
            quantity: 1,
            giftQuantity: 0,
            extras: [],
          },
        ],
        { source: 'none' },
        undefined,
        { useSnapshotPrices: true },
      );

      expect(snapshotResult.items[0].price).toBe(100);
      expect(snapshotResult.totals.total).toBe(115);
    });

    it('ignores sentAt kitchen updates on CANCELLED orders and invalid PAID transitions (B31)', async () => {
      const repo = {
        findById: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'ord-cancelled',
            status: OrderStatusDto.cancelled,
            orderType: OrderTypeDto.local,
            items: [],
            payments: [],
            total: 100,
          })
          .mockResolvedValueOnce({
            id: 'ord-paid',
            status: OrderStatusDto.paid,
            orderType: OrderTypeDto.local,
            items: [],
            payments: [],
            total: 100,
          }),
        updateItemsKitchenStatus: jest.fn(),
        updateOperationalStatus: jest.fn(),
        update: jest.fn(),
      };
      const service = new OrdersService(
        repo as never,
        { emit: jest.fn() } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );

      const cancelledResult = await service.updateStatus('ord-cancelled', {
        status: OrderStatusDto.ready,
        sentAt: 1794600000000,
      });
      const paidInvalidResult = await service.updateStatus('ord-paid', {
        status: OrderStatusDto.pending,
        sentAt: 1794600000000,
      });

      expect(cancelledResult.status).toBe(OrderStatusDto.cancelled);
      expect(paidInvalidResult.status).toBe(OrderStatusDto.paid);
      expect(repo.updateItemsKitchenStatus).not.toHaveBeenCalled();
      expect(repo.updateOperationalStatus).not.toHaveBeenCalled();
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('rejects assigning a waiter to non-local or table-less orders (B34)', async () => {
      const repo = {
        findById: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'ord-delivery',
            status: OrderStatusDto.pending,
            orderType: OrderTypeDto.delivery,
            linkedTables: [],
            items: [],
            payments: [],
          })
          .mockResolvedValueOnce({
            id: 'ord-takeout',
            status: OrderStatusDto.pending,
            orderType: OrderTypeDto.local,
            linkedTables: [],
            items: [],
            payments: [],
          }),
        update: jest.fn(),
      };
      const service = new OrdersService(
        repo as never,
        { emit: jest.fn() } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      const cashier = {
        id: 'user-1',
        username: 'cajero1',
        role: UserRoleDto.cajero,
        permissions: ['orders.write'],
      };

      await expect(
        service.assignWaiter('ord-delivery', 'waiter-1', cashier),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.assignWaiter('ord-takeout', 'waiter-1', cashier),
      ).rejects.toThrow(BadRequestException);
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('creates and finalizes immediate PAID orders in a single transaction and invokes correlativo persistence on failure (B34)', async () => {
      const sharedTx = { id: 'tx-1' };
      const createdOrder = {
        id: 'ord-paid-1',
        status: OrderStatusDto.pending,
        orderType: OrderTypeDto.llevar,
        items: [],
        payments: [
          {
            method: PaymentMethodDto.EFECTIVO,
            amount: 115,
            originalAmount: 115,
          },
        ],
        total: 115,
      };
      const repo = {
        create: jest.fn().mockResolvedValue(createdOrder),
        findById: jest.fn(),
      };
      const eventEmitter = { emit: jest.fn() };
      const pricing = {
        normalizeComboItems: jest.fn().mockResolvedValue([]),
        resolvePromotion: jest.fn().mockResolvedValue({ source: 'none' }),
        calculateWithPrices: jest.fn().mockResolvedValue({
          items: [],
          totals: {
            subTotal: 100,
            discountAmount: 0,
            taxAmount: 15,
            total: 115,
          },
        }),
      };
      const finalizationError = new ConflictException('Correlativo agotado');
      const finalization = {
        finalize: jest.fn().mockRejectedValue(finalizationError),
        persistTerminalCorrelativoStatusIfNeeded: jest
          .fn()
          .mockResolvedValue(undefined),
      };
      const referenceResolver = {
        resolve: jest.fn().mockResolvedValue({
          customerId: undefined,
          cashierId: 'cashier-1',
          shiftId: 'shift-1',
        }),
      };
      const prisma = {
        appConfig: {
          findUnique: jest
            .fn()
            .mockImplementation(({ where }: { where: { id: string } }) =>
              Promise.resolve(
                where.id === 'payment_methods'
                  ? {
                      data: {
                        methods: [
                          {
                            id: 'cash-nio',
                            name: 'Efectivo',
                            type: 'CASH',
                            currency: 'NIO',
                            requiresReference: false,
                            commissionRate: 0,
                            isActive: true,
                          },
                          {
                            id: 'card-generic',
                            name: 'Tarjeta',
                            type: 'CARD_POS',
                            currency: 'NIO',
                            requiresReference: true,
                            commissionRate: 0,
                            isActive: true,
                          },
                        ],
                      },
                    }
                  : where.id === 'void_waste_policies'
                    ? {
                        data: {
                          reasons: [
                            {
                              id: 'error-comanda-mesero',
                              label: 'Error de comanda',
                              category: 'SERVICE',
                              isActive: true,
                              countsAsWaste: false,
                              requiresSupervisor: false,
                            },
                          ],
                        },
                      }
                    : null,
              ),
            ),
        },
        $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
          fn(sharedTx),
        ),
      };
      const service = new OrdersService(
        repo as never,
        eventEmitter as never,
        pricing as never,
        finalization as never,
        {} as never,
        referenceResolver as never,
        {} as never,
        {} as never,
        {} as never,
        prisma as never,
      );

      await expect(
        service.create(
          {
            orderType: OrderTypeDto.llevar,
            status: OrderStatusDto.paid,
            items: [],
            payments: [
              {
                method: PaymentMethodDto.EFECTIVO,
                amount: 115,
                originalAmount: 115,
              },
            ],
          } as never,
          {
            id: 'cashier-1',
            username: 'cajero1',
            role: UserRoleDto.cajero,
            permissions: ['orders.write', 'orders.finalize'],
          },
        ),
      ).rejects.toThrow(ConflictException);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(repo.create).toHaveBeenCalledWith(expect.any(Object), sharedTx);
      expect(finalization.finalize).toHaveBeenCalledWith(
        createdOrder,
        expect.objectContaining({ finalTotal: 115 }),
        expect.objectContaining({ id: 'cashier-1' }),
        sharedTx,
      );
      expect(
        finalization.persistTerminalCorrelativoStatusIfNeeded,
      ).toHaveBeenCalledWith(finalizationError);
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('derives authoritative timestamp, cashier, shift and payment attribution on the server (B38)', async () => {
      const before = Date.now();
      const repo = {
        create: jest
          .fn()
          .mockImplementation((payload: Record<string, unknown>) =>
            Promise.resolve({
              id: 'ord-auth-1',
              ...payload,
              linkedTables: [],
              payments: payload.payments ?? [],
            }),
          ),
        findById: jest.fn(),
      };
      const referenceResolver = {
        resolve: jest.fn().mockResolvedValue({
          customerId: undefined,
          cashierId: 'cashier-jwt',
          shiftId: 'active-shift-99',
        }),
      };
      const pricing = {
        normalizeComboItems: jest.fn().mockResolvedValue([]),
        resolvePromotion: jest.fn().mockResolvedValue({ source: 'none' }),
        calculateWithPrices: jest.fn().mockResolvedValue({
          items: [],
          totals: {
            subTotal: 100,
            discountAmount: 0,
            taxAmount: 15,
            total: 115,
          },
        }),
      };
      const prisma = {
        appConfig: {
          findUnique: jest
            .fn()
            .mockImplementation(({ where }: { where: { id: string } }) =>
              Promise.resolve(
                where.id === 'payment_methods'
                  ? {
                      data: {
                        methods: [
                          {
                            id: 'cash-nio',
                            name: 'Efectivo',
                            type: 'CASH',
                            currency: 'NIO',
                            requiresReference: false,
                            commissionRate: 0,
                            isActive: true,
                          },
                          {
                            id: 'card-generic',
                            name: 'Tarjeta',
                            type: 'CARD_POS',
                            currency: 'NIO',
                            requiresReference: true,
                            commissionRate: 0,
                            isActive: true,
                          },
                        ],
                      },
                    }
                  : where.id === 'void_waste_policies'
                    ? {
                        data: {
                          reasons: [
                            {
                              id: 'error-comanda-mesero',
                              label: 'Error de comanda',
                              category: 'SERVICE',
                              isActive: true,
                              countsAsWaste: false,
                              requiresSupervisor: false,
                            },
                          ],
                        },
                      }
                    : null,
              ),
            ),
        },
        $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({}),
        ),
      };
      const service = new OrdersService(
        repo as never,
        { emit: jest.fn() } as never,
        pricing as never,
        {} as never,
        {} as never,
        referenceResolver as never,
        {} as never,
        {} as never,
        {} as never,
        prisma as never,
      );

      await service.create(
        {
          orderType: OrderTypeDto.local,
          status: OrderStatusDto.pending,
          timestamp: new Date('2020-01-01T00:00:00.000Z'),
          shiftId: 'closed-shift-1',
          cashierId: 'impersonated-admin',
          cashierSnapshotName: 'admin',
          items: [],
          payments: [
            {
              method: PaymentMethodDto.EFECTIVO,
              amount: 115,
              cashierId: 'impersonated-admin',
              cashierSnapshotName: 'admin',
            } as never,
          ],
          total: 115,
        } as never,
        {
          id: 'cashier-jwt',
          username: 'cajero_real',
          role: UserRoleDto.cajero,
          permissions: ['orders.write'],
        },
      );

      expect(referenceResolver.resolve).toHaveBeenCalledWith(
        expect.not.objectContaining({
          shiftId: 'closed-shift-1',
        }),
      );
      expect(referenceResolver.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          cashierId: 'cashier-jwt',
          cashierSnapshotName: 'cajero_real',
        }),
      );
      const createPayload = repo.create.mock.calls[0]?.[0] as {
        timestamp: Date;
        shiftId: string;
        cashierId: string;
        cashierSnapshotName: string;
        payments: Array<{ cashierId?: string; cashierSnapshotName?: string }>;
      };
      expect(createPayload.timestamp.getTime()).toBeGreaterThanOrEqual(before);
      expect(createPayload.shiftId).toBe('active-shift-99');
      expect(createPayload.cashierId).toBe('cashier-jwt');
      expect(createPayload.cashierSnapshotName).toBe('cajero_real');
      expect(createPayload.payments[0]).toMatchObject({
        cashierId: 'cashier-jwt',
        cashierSnapshotName: 'cajero_real',
      });
    });

    it('calculates discount for exhausted coupons only when allowConsumedCoupon is enabled (B37)', async () => {
      const coupons = {
        findById: jest.fn().mockResolvedValue({
          id: 7,
          status: 'Agotado',
          discountType: 'porcentaje',
          discountValue: 10,
          maxUses: 1,
          currentUses: 1,
        }),
      };
      const productsService = {
        getProductById: jest.fn().mockResolvedValue({
          id: 'prod-1',
          name: 'Pizza',
          categoryId: 'cat-1',
          isCombo: false,
          isDiscountable: true,
          prices: [{ size: 'mediana', price: 100 }],
          extras: [],
        }),
      };
      const appConfigService = {
        getByIdOrDefault: jest.fn().mockImplementation((key: string) =>
          key === 'packaging_sizes'
            ? Promise.resolve({ data: { sizes: [] } })
            : Promise.resolve({
                data: { isExonerated: false, taxes: [{ percentage: 15 }] },
              }),
        ),
      };
      const pricing = new OrderPricingService(
        productsService as never,
        appConfigService as never,
        coupons as never,
        {} as never,
        {} as never,
      );
      const item = {
        productId: 'prod-1',
        name: 'Pizza',
        price: 100,
        size: 'mediana',
        quantity: 1,
        giftQuantity: 0,
        extras: [],
      };

      await expect(
        pricing.calculateWithPrices([item], { source: 'coupon', cuponId: 7 }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        pricing.calculateWithPrices(
          [item],
          { source: 'coupon', cuponId: 7 },
          undefined,
          { allowConsumedCoupon: true },
        ),
      ).resolves.toMatchObject({
        totals: {
          subTotal: 100,
          discountAmount: 10,
          taxAmount: 13.5,
          total: 103.5,
        },
      });
    });
  });
});

describe('Pass-5 remaining integrity safeguards (B54 & B59)', () => {
  it('B59 — redondea descuento e impuesto a 2 decimales antes de sumar el total', async () => {
    const productsService = {
      getProductById: jest.fn().mockResolvedValue({
        id: 'prod-round-1',
        name: 'Pizza Personal',
        categoryId: 'cat-1',
        isCombo: false,
        prices: [{ size: 'mediana', price: 10.04 }],
        extras: [],
      }),
    };
    const appConfigService = {
      getByIdOrDefault: jest.fn().mockImplementation((key: string) =>
        key === 'packaging_sizes'
          ? Promise.resolve({ data: { sizes: [] } })
          : Promise.resolve({
              data: { isExonerated: false, taxes: [{ percentage: 15 }] },
            }),
      ),
    };
    const coupons = {
      findById: jest.fn().mockResolvedValue({
        id: 7,
        status: 'Activo',
        discountType: 'porcentaje',
        discountValue: 10,
        maxUses: 0,
        currentUses: 0,
      }),
    };

    const pricing = new OrderPricingService(
      productsService as never,
      appConfigService as never,
      coupons as never,
      {} as never,
      {} as never,
    );

    const result = await pricing.calculateWithPrices(
      [
        {
          productId: 'prod-round-1',
          name: 'Pizza Personal',
          price: 10.04,
          size: 'mediana',
          quantity: 1,
          giftQuantity: 0,
          extras: [],
        },
      ],
      { source: 'coupon', cuponId: 7 },
    );

    expect(result.totals).toEqual({
      subTotal: 10.04,
      discountAmount: 1,
      taxAmount: 1.36,
      total: 10.4,
    });
    expect(
      Number(
        (
          result.totals.subTotal -
          result.totals.discountAmount +
          result.totals.taxAmount
        ).toFixed(2),
      ),
    ).toBe(result.totals.total);
  });

  it('B54 — rechaza expectedUpdatedAt obsoleto en updateStatus y lo propaga hacia finalize (-> paid)', async () => {
    const existing: OrderEntity = {
      id: 'ord-b54-1',
      status: OrderStatusDto.pending,
      orderType: OrderTypeDto.local,
      total: 100,
      subTotal: 100,
      discountAmount: 0,
      taxAmount: 0,
      timestamp: new Date('2026-11-13T12:00:00.000Z'),
      updatedAt: new Date('2026-11-13T12:05:00.000Z'),
      items: [],
      payments: [{ method: PaymentMethodDto.EFECTIVO, amount: 100 } as never],
    };
    const repo = {
      findById: jest.fn().mockResolvedValue(existing),
      update: jest.fn(),
      updateOperationalStatus: jest.fn(),
    };
    const service = new OrdersService(
      repo as never,
      { emit: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const user = {
      id: 'cashier-1',
      username: 'cajero',
      role: UserRoleDto.cajero,
    };

    await expect(
      service.updateStatus(
        'ord-b54-1',
        {
          status: OrderStatusDto.preparing,
          expectedUpdatedAt: '2026-11-13T12:04:00.000Z',
        },
        user,
      ),
    ).rejects.toThrow(ConflictException);
    expect(repo.update).not.toHaveBeenCalled();
    expect(repo.updateOperationalStatus).not.toHaveBeenCalled();

    const finalizeSpy = jest
      .spyOn(service, 'finalize')
      .mockResolvedValue({ ...existing, status: OrderStatusDto.paid });

    await service.updateStatus(
      'ord-b54-1',
      {
        status: OrderStatusDto.paid,
        expectedUpdatedAt: '2026-11-13T12:05:00.000Z',
      },
      user,
    );

    expect(finalizeSpy).toHaveBeenCalledWith(
      'ord-b54-1',
      expect.objectContaining({
        expectedUpdatedAt: '2026-11-13T12:05:00.000Z',
        payments: [
          expect.objectContaining({
            method: PaymentMethodDto.EFECTIVO,
            amount: 100,
          }),
        ],
      }),
      user,
    );
  });

  it('B54 — detecta carrera concurrente de updatedAt bajo SELECT FOR UPDATE al anular una orden', async () => {
    const existing: OrderEntity = {
      id: 'ord-b54-cancel',
      status: OrderStatusDto.pending,
      orderType: OrderTypeDto.local,
      total: 100,
      subTotal: 100,
      discountAmount: 0,
      taxAmount: 0,
      timestamp: new Date('2026-11-13T12:00:00.000Z'),
      updatedAt: new Date('2026-11-13T12:05:00.000Z'),
      items: [],
      payments: [],
    };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([
        {
          status: 'PENDING',
          updatedAt: new Date('2026-11-13T12:06:00.000Z'),
        },
      ]),
      order: { update: jest.fn() },
    };
    const prisma = {
      appConfig: {
        findUnique: jest
          .fn()
          .mockImplementation(({ where }: { where: { id: string } }) =>
            Promise.resolve(
              where.id === 'payment_methods'
                ? {
                    data: {
                      methods: [
                        {
                          id: 'cash-nio',
                          name: 'Efectivo',
                          type: 'CASH',
                          currency: 'NIO',
                          requiresReference: false,
                          commissionRate: 0,
                          isActive: true,
                        },
                        {
                          id: 'card-generic',
                          name: 'Tarjeta',
                          type: 'CARD_POS',
                          currency: 'NIO',
                          requiresReference: true,
                          commissionRate: 0,
                          isActive: true,
                        },
                      ],
                    },
                  }
                : where.id === 'void_waste_policies'
                  ? {
                      data: {
                        reasons: [
                          {
                            id: 'error-comanda-mesero',
                            label: 'Error de comanda',
                            category: 'SERVICE',
                            isActive: true,
                            countsAsWaste: false,
                            requiresSupervisor: false,
                          },
                        ],
                      },
                    }
                  : null,
            ),
          ),
      },
      $transaction: jest.fn(async (cb: (client: unknown) => Promise<unknown>) =>
        cb(tx),
      ),
    };
    const repo = {
      findById: jest.fn().mockResolvedValue(existing),
    };
    const cancellationAuthorization = {
      authorize: jest.fn().mockResolvedValue(undefined),
    };
    const service = new OrdersService(
      repo as never,
      { emit: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      cancellationAuthorization as never,
      {} as never,
      prisma as never,
    );

    await expect(
      service.updateStatus(
        'ord-b54-cancel',
        {
          status: OrderStatusDto.cancelled,
          expectedUpdatedAt: '2026-11-13T12:05:00.000Z',
          cancelReasonId: 'error-comanda-mesero',
        },
        {
          id: 'admin-1',
          username: 'admin',
          role: UserRoleDto.admin,
        },
      ),
    ).rejects.toThrow(ConflictException);
    expect(tx.order.update).not.toHaveBeenCalled();
  });

  it('B60 & F79 — updateStatus bloquea fila con FOR UPDATE, protege items con operationalItemsOnly y permite liberar mesa vacía con motivo fallback', async () => {
    const existing: OrderEntity = {
      id: 'ord-b60-1',
      status: OrderStatusDto.pending,
      orderType: OrderTypeDto.local,
      total: 100,
      subTotal: 100,
      discountAmount: 0,
      taxAmount: 0,
      timestamp: new Date('2026-11-13T12:00:00.000Z'),
      updatedAt: new Date('2026-11-13T12:05:00.000Z'),
      items: [
        {
          id: 1,
          productId: 'prod-1',
          name: 'Pizza',
          price: 100,
          size: 'mediana',
          quantity: 1,
          giftQuantity: 0,
          extras: [],
        },
      ],
      payments: [],
    };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([
        {
          status: 'PAID',
          updatedAt: new Date('2026-11-13T12:05:00.000Z'),
        },
      ]),
    };
    const prisma = {
      $transaction: jest.fn(async (cb: (client: unknown) => Promise<unknown>) =>
        cb(tx),
      ),
    };
    const repo = {
      findById: jest.fn().mockResolvedValue(existing),
      update: jest.fn().mockImplementation(async (_id, data) => ({
        ...existing,
        status: data.status,
      })),
      updateOperationalStatus: jest.fn(),
    };
    const service = new OrdersService(
      repo as never,
      { emit: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      prisma as never,
    );

    await service.updateStatus(
      'ord-b60-1',
      {
        status: OrderStatusDto.ready,
        expectedUpdatedAt: '2026-11-13T12:05:00.000Z',
      },
      {
        id: 'cashier-1',
        username: 'cajero',
        role: UserRoleDto.cajero,
      },
    );

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(repo.update).toHaveBeenCalledWith(
      'ord-b60-1',
      expect.objectContaining({
        status: OrderStatusDto.paid,
        operationalItemsOnly: true,
      }),
      tx,
    );
  });

  it('D02, D03, D04, D06, D14, D17 — idempotencia en reintento de cobro, precios congelados en splitCheckout, bloqueo de retroceso en correlativo, hito DELIVERED ante KDS, centavos enteros y autoría de cobro', async () => {
    // 1. D02: Reintentar OrdersService.create con un dto.id ya cobrado devuelve la orden existente sin duplicar venta ni correlativo
    const alreadyPaidOrder: OrderEntity = {
      id: 'ORD-IDEMPOTENT-1',
      status: OrderStatusDto.paid,
      orderType: OrderTypeDto.local,
      cashierId: 'cashier-1',
      cashierSnapshotName: 'cajero1',
      invoiceNumber: 'NOV26-00042',
      total: 120,
      subTotal: 120,
      discountAmount: 0,
      taxAmount: 0,
      timestamp: new Date('2026-11-19T18:00:00.000Z'),
      items: [],
      payments: [{ method: PaymentMethodDto.EFECTIVO, amount: 120 } as never],
    };
    const idempotentRepo = {
      findById: jest.fn().mockResolvedValue(alreadyPaidOrder),
      create: jest.fn(),
    };
    const idempotentService = new OrdersService(
      idempotentRepo as never,
      { emit: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const retriedResult = await idempotentService.create(
      {
        id: 'ORD-IDEMPOTENT-1',
        items: [],
        total: 120,
        orderType: OrderTypeDto.local,
        status: OrderStatusDto.paid,
        payments: [{ method: PaymentMethodDto.EFECTIVO, amount: 120 }],
      },
      { id: 'cashier-1', username: 'cajero1', role: UserRoleDto.cajero },
    );
    expect(retriedResult.id).toBe('ORD-IDEMPOTENT-1');
    expect(retriedResult.invoiceNumber).toBe('NOV26-00042');
    expect(idempotentRepo.create).not.toHaveBeenCalled();

    // 2. D03: splitCheckout por productos respeta el precio snapshot (C$120) aunque el catálogo haya subido a C$135
    const catalogChangedProductsService = {
      getProductById: jest.fn().mockResolvedValue({
        id: 'prod-snap-1',
        name: 'Pizza Clásica',
        categoryId: 'cat-1',
        isCombo: false,
        prices: [{ size: 'mediana', price: 135 }],
        extras: [],
      }),
    };
    const exoneratedTaxConfigService = {
      getByIdOrDefault: jest
        .fn()
        .mockImplementation((key: string) =>
          key === 'packaging_sizes'
            ? Promise.resolve({ data: { sizes: [] } })
            : Promise.resolve({ data: { isExonerated: true, taxes: [] } }),
        ),
    };
    const realPricing = new OrderPricingService(
      catalogChangedProductsService as never,
      exoneratedTaxConfigService as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const parentWithSnapshot120: OrderEntity = {
      id: 'ord-parent-d03',
      customerPhone: '88881111',
      customerAddress: 'Dirección de la orden',
      status: OrderStatusDto.pending,
      orderType: OrderTypeDto.local,
      total: 240,
      subTotal: 240,
      discountAmount: 0,
      taxAmount: 0,
      timestamp: new Date('2026-11-19T18:00:00.000Z'),
      updatedAt: new Date('2026-11-19T18:00:00.000Z'),
      items: [
        {
          id: 99,
          productId: 'prod-snap-1',
          name: 'Pizza Clásica',
          price: 120,
          size: 'mediana',
          quantity: 2,
          giftQuantity: 0,
          extras: [],
        },
      ],
      payments: [],
    };
    let savedParentData: any;
    let savedChildData: any;
    const splitRepo = {
      findById: jest.fn().mockImplementation(async (orderId: string) => {
        if (orderId === 'ord-parent-d03') return parentWithSnapshot120;
        return {
          ...savedChildData,
          id: 'ord-child-d03',
          status: OrderStatusDto.paid,
          invoice: { invoiceNumber: 'NOV26-00050' },
        };
      }),
      update: jest.fn().mockImplementation(async (_id, data) => {
        savedParentData = data;
        return { ...parentWithSnapshot120, ...data };
      }),
      create: jest.fn().mockImplementation(async (data) => {
        savedChildData = data;
        return { id: 'ord-child-d03', ...data };
      }),
    };
    const splitTx = {
      $queryRaw: jest.fn().mockResolvedValue([
        {
          id: 'ord-parent-d03',
          status: 'PENDING',
          updatedAt: new Date('2026-11-19T18:00:00.000Z'),
          invoiceNumber: null,
        },
      ]),
      order: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    const splitPrisma = {
      order: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      appConfig: {
        findUnique: jest.fn().mockResolvedValue({
          data: {
            methods: [
              {
                id: 'cash-nio',
                name: 'Efectivo',
                type: 'CASH',
                currency: 'NIO',
                requiresReference: false,
                commissionRate: 0,
                isActive: true,
              },
            ],
          },
        }),
      },
      $transaction: jest.fn(async (cb: (client: unknown) => Promise<unknown>) =>
        cb(splitTx),
      ),
    };
    const splitService = new OrdersService(
      splitRepo as never,
      { emit: jest.fn() } as never,
      realPricing,
      {
        issueInTransaction: jest.fn().mockResolvedValue(undefined),
        persistTerminalCorrelativoStatusIfNeeded: jest.fn(),
      } as never,
      {} as never,
      {
        resolve: jest.fn().mockResolvedValue({
          customerId: undefined,
          cashierId: 'cashier-1',
          shiftId: 'shift-1',
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      splitPrisma as never,
    );

    await splitService.splitCheckout(
      'ord-parent-d03',
      {
        mode: 'items',
        accountName: 'Persona 1',
        items: [
          {
            id: 99,
            productId: 'prod-snap-1',
            name: 'Pizza Clásica',
            price: 120,
            size: 'mediana',
            quantity: 1,
            giftQuantity: 0,
            extras: [],
          },
        ],
        payments: [{ method: PaymentMethodDto.EFECTIVO, amount: 120 }],
        customerRuc: 'RUC-PRUEBA-1',
        expectedUpdatedAt: '2026-11-19T18:00:00.000Z',
      } as never,
      { id: 'cashier-1', username: 'cajero1', role: UserRoleDto.cajero },
    );

    expect(savedChildData.total).toBe(120);
    expect(savedChildData.customerRucSnapshot).toBe('RUC-PRUEBA-1');
    expect(savedChildData.customerPhoneSnapshot).toBe('88881111');
    expect(savedChildData.customerAddress).toBe('Dirección de la orden');
    expect(savedChildData.items[0].price).toBe(120);
    expect(savedChildData.items[0].id).toBeUndefined();
    expect(savedParentData.total).toBe(120);
    expect(savedParentData.items[0].price).toBe(120);

    // Un combo y su empaque histórico siguen siendo cobrables si el catálogo cambió.
    catalogChangedProductsService.getProductById.mockClear();
    catalogChangedProductsService.getProductById.mockRejectedValue(
      new Error('Combo retirado del catálogo'),
    );
    const comboSelection = {
      groupId: 'grupo-histórico',
      groupName: 'Bebida',
      productId: 'bebida-histórica',
      productName: 'Té frío',
      quantity: 1,
      extraPrice: 0,
      requiresPreparation: false,
    };
    parentWithSnapshot120.total = 140;
    parentWithSnapshot120.subTotal = 140;
    parentWithSnapshot120.items = [
      {
        ...parentWithSnapshot120.items[0],
        productId: 'combo-histórico',
        categoryId: 'combos',
        name: 'Combo histórico',
        isCombo: true,
        comboSelections: [comboSelection],
        quantity: 1,
      },
      {
        id: 100,
        name: 'Empaque mediano',
        price: 20,
        size: 'mediano',
        quantity: 1,
        giftQuantity: 0,
        extras: [],
      },
    ];
    // Si caja ya seleccionó el empaque del padre, debe cobrarse la misma línea
    // congelada una sola vez, igual que al trasladarla por el saldo final.
    for (const selectedPackaging of [false, true]) {
      await splitService.splitCheckout(
        'ord-parent-d03',
        {
          mode: 'items',
          accountName: 'Última subcuenta',
          items: [
            { ...parentWithSnapshot120.items[0], comboSelections: [] },
            ...(selectedPackaging
              ? [{ ...parentWithSnapshot120.items[1], price: 0.01 }]
              : []),
          ],
          payments: [{ method: PaymentMethodDto.EFECTIVO, amount: 140 }],
          expectedUpdatedAt: '2026-11-19T18:00:00.000Z',
        } as never,
        { id: 'cashier-1', username: 'cajero1', role: UserRoleDto.cajero },
      );
      expect(savedChildData.total).toBe(140);
      expect(savedChildData.items).toMatchObject([
        { price: 120, comboSelections: [comboSelection] },
        { price: 20, name: 'Empaque mediano', splitTransferredFromParent: true },
      ]);
      expect(savedParentData.items).toEqual([]);
    }
    expect(catalogChangedProductsService.getProductById).not.toHaveBeenCalled();

    // 3. D04: PrismaCorrelativosRepository.update rechaza retroceso de currentNumber (ej. 32 -> 31)
    const correlativoTx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'corr-1' }]),
      correlativo: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'corr-1',
          documentType: DocumentType.FACTURA,
          resolutionNumber: 'RES-1',
          prefix: 'NOV26-',
          startNumber: 1,
          endNumber: 1000,
          currentNumber: 32,
          issueDate: new Date('2026-11-01T00:00:00.000Z'),
          expirationDate: new Date('2026-11-30T23:59:59.000Z'),
          status: CorrelativoStatus.ACTIVO,
          createdAt: new Date('2026-11-01T00:00:00.000Z'),
        }),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      order: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    const correlativosRepo = new PrismaCorrelativosRepository({
      $transaction: jest.fn((cb: (tx: unknown) => unknown) =>
        cb(correlativoTx),
      ),
    } as never);
    await expect(
      correlativosRepo.update('corr-1', { currentNumber: 31 }),
    ).rejects.toThrow(/no puede retroceder/i);

    // 4. D06: Orden delivery confirmada como DELIVERED no retrocede a READY cuando cocina marca Entregar después
    const deliveredDeliveryOrder: OrderEntity = {
      id: 'ord-del-d06',
      status: OrderStatusDto.delivered,
      orderType: OrderTypeDto.delivery,
      driverId: 'driver-1',
      deliveredAt: new Date('2026-11-19T18:30:00.000Z'),
      total: 200,
      subTotal: 200,
      discountAmount: 0,
      taxAmount: 0,
      timestamp: new Date('2026-11-19T18:00:00.000Z'),
      updatedAt: new Date('2026-11-19T18:30:00.000Z'),
      items: [
        {
          id: 501,
          productId: 'prod-1',
          name: 'Pizza',
          price: 200,
          size: 'grande',
          quantity: 1,
          giftQuantity: 0,
          kitchenId: 'kitchen-1',
          requiresPreparation: true,
          isSentToKitchen: true,
          sentAt: new Date('2026-11-19T18:01:00.000Z'),
          kitchenStatus: KitchenStatusDto.delivered,
          extras: [],
        },
      ],
      payments: [],
    };
    const d06Tx = {
      $queryRaw: jest.fn().mockResolvedValue([
        {
          status: 'DELIVERED',
          updatedAt: new Date('2026-11-19T18:30:00.000Z'),
        },
      ]),
    };
    const d06Repo = {
      findById: jest.fn().mockResolvedValue(deliveredDeliveryOrder),
      updateItemsKitchenStatus: jest.fn().mockResolvedValue(undefined),
      updateOperationalStatus: jest
        .fn()
        .mockResolvedValue(new Date('2026-11-19T18:31:00.000Z')),
    };
    const d06Service = new OrdersService(
      d06Repo as never,
      { emit: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        getAssignedKitchenIdForDate: jest.fn().mockResolvedValue('kitchen-1'),
      } as never,
      {
        $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(d06Tx)),
      } as never,
    );
    const afterKitchenDeliver = await d06Service.updateStatus(
      'ord-del-d06',
      {
        status: OrderStatusDto.delivered,
        sentAt: new Date('2026-11-19T18:01:00.000Z').getTime(),
        kitchenId: 'kitchen-1',
      },
      { id: 'cook-1', username: 'cocinero1', role: UserRoleDto.cocinero },
    );
    expect(afterKitchenDeliver.status).toBe(OrderStatusDto.delivered);
    expect(d06Repo.updateOperationalStatus).toHaveBeenCalledWith(
      'ord-del-d06',
      expect.objectContaining({ status: OrderStatusDto.delivered }),
      d06Tx,
    );

    // 5. D14: assertPaymentsMatchTotal aplica la misma tolerancia de 1 centavo tanto en C$10 como en C$100
    expect(() =>
      assertPaymentsMatchTotal(10, [{ amount: 10.01 }]),
    ).not.toThrow();
    expect(() =>
      assertPaymentsMatchTotal(100, [{ amount: 100.01 }]),
    ).not.toThrow();
    expect(() => assertPaymentsMatchTotal(100, [{ amount: 100.02 }])).toThrow(
      BadRequestException,
    );

    // 6. D17: InvoiceIssuingService registra en ORDER_FINALIZED al operador que ejecuta el cobro y no al creador previo
    const systemLogCreate = jest.fn().mockResolvedValue({ id: 1 });
    const d17Tx = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([{ id: 'ord-d17', updatedAt: new Date() }])
        .mockResolvedValueOnce([{ id: 'corr-d17' }]),
      $executeRaw: jest.fn().mockResolvedValue(1),
      order: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'ord-d17',
          parentOrderId: null,
          status: 'PENDING',
          cashierId: 'waiter-creator-1',
          cashierSnapshotName: 'mesero_creador',
          shiftId: 'shift-1',
          invoiceNumber: null,
          pendingCertificateSerials: [],
        }),
        update: jest.fn().mockResolvedValue({}),
        count: jest.fn().mockResolvedValue(0),
      },
      shift: {
        findFirst: jest.fn().mockResolvedValue({ id: 'shift-1' }),
      },
      correlativo: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'corr-d17',
          documentType: DocumentType.FACTURA,
          resolutionNumber: 'RES-D17',
          prefix: '',
          startNumber: 1,
          endNumber: 100,
          currentNumber: 5,
          expirationDate: new Date('2099-12-31T00:00:00.000Z'),
          status: CorrelativoStatus.ACTIVO,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      orderItem: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      systemLog: {
        create: systemLogCreate,
      },
    };
    const issuingService = new InvoiceIssuingService();
    await issuingService.issue(d17Tx as never, {
      orderId: 'ord-d17',
      dto: {
        payments: [{ method: PaymentMethodDto.EFECTIVO, amount: 150 }],
      },
      totals: { subTotal: 150, discountAmount: 0, taxAmount: 0, total: 150 },
      promotion: { source: 'none' },
      cashierId: 'cashier-executor-2',
      cashierSnapshotName: 'cajero_cobrador',
      actorUserId: 'cashier-executor-2',
      actorUsername: 'cajero_cobrador',
    });
    expect(systemLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'cashier-executor-2',
        user: 'cajero_cobrador',
        action: 'ORDER_FINALIZED',
      }),
    });
  });
});
