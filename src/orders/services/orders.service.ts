import { createHash } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  ORDERS_REPOSITORY,
  type IOrdersRepository,
} from '../interfaces/orders.repository';
import type { CreateOrderDto } from '../dto/create-order.dto';
import type { UpdateOrderStatusDto } from '../dto/update-order-status.dto';
import type { UpdateOrderItemsDto } from '../dto/update-order-items.dto';
import type { FinalizeOrderDto } from '../dto/finalize-order.dto';
import type { SplitOrderCheckoutDto } from '../dto/split-order-checkout.dto';
import { OrderStatusDto } from '../dto/order-status.dto';
import { OrderPromotionSourceDto } from '../dto/order-promotion-source.dto';
import { KitchenStatusDto } from '../dto/kitchen-status.dto';
import type { CartItemEntity } from '../entities/order-item.entity';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { OrderPricingService } from './order-pricing.service';
import { OrderFinalizationService } from './order-finalization.service';
import {
  assertPaymentsMatchTotal,
  normalizeAndValidateOrderPayments,
  reconcileSplitOrderPayments,
} from '../validators/order-payments.validator';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface';
import { UserRoleDto } from '../../common';
import { HiddenKitchenTicketsService } from './hidden-kitchen-tickets.service';
import { OrderReferenceResolverService } from './order-reference-resolver.service';
import { OrderTableAssignmentsService } from './order-table-assignments.service';
import { OrderCancellationAuthorizationService } from './order-cancellation-authorization.service';
import {
  ORDER_SYNCHRONIZED_EVENT,
  type OrderSynchronizationMutation,
} from '../events/order-synchronized.event';
import type { OrderEntity } from '../entities/order.entity';
import {
  isDeliveryChargeOrderItem,
  isPackagingOrderItem,
  isSplitBillCreditOrderItem,
  isSplitBillOrderItem,
  isSplitBillPartialPaymentItem,
  isSplitSupplementalItem,
  requiresKitchenPreparation,
} from '../validators/order-item-kind';
import {
  extractCertificateSerialFromNote,
  hasValeNotePrefix,
} from '../validators/order-certificate.validator';
import {
  getSplitFamilyState,
  isSameStoredPromotion,
  isSplitDiscountAdjustmentCandidate,
} from '../validators/order-promotion.validator';
import { KitchensService } from '../../kitchens/kitchens.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CertificadoStatus, Prisma, UserRole } from '@prisma/client';
import { OrderTypeDto } from '../dto/order-type.dto';
import {
  DEFAULT_SERVICE_SLA_CONFIG,
  SERVICE_SLA_CONFIG_ID,
  normalizeServiceSlaConfig,
} from '../../common/service-sla.config';
import {
  DEFAULT_VOID_WASTE_POLICY_CONFIG,
  VOID_WASTE_POLICY_CONFIG_ID,
  normalizeVoidWastePolicyConfig,
  type CancellationReasonPolicy,
  type VoidWastePolicyConfig,
} from '../../common/void-waste-policy.config';
import {
  DEFAULT_PAYMENT_METHODS_CONFIG,
  PAYMENT_METHODS_CONFIG_ID,
  normalizePaymentMethodsConfig,
  resolveOperationalPaymentMethods,
} from '../../common/payment-methods.config';
import type { OrderPaymentDto } from '../dto/order-payment.dto';
import { collectOrderKitchenIds } from '../mappers/orders.mapper';
import { resolveDeliveryCharge } from '../validators/order-delivery.validator';
import {
  DELIVERY_PRICES_ID,
  DELIVERY_RULES_ID,
  usesDeliveryZonePricing,
} from '../../app-config/delivery-rules.config';
import { SyncOutboxWriterService } from '../../sync/services/sync-outbox-writer.service';
import {
  acquirePaymentAttemptLockIfSupported,
  assertExternalPaymentReferencesNotDuplicated,
  computePaymentAttemptFingerprint,
  lookupAndValidatePaymentAttempt,
  normalizePaymentAttemptId,
  recordPaymentAttemptIfSupported,
} from '../validators/payment-attempt.validator';

const CHECKOUT_ATTEMPT_ID = /^ORD-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const CHECKOUT_ATTEMPT_ACTION = 'ORDER_CHECKOUT_ATTEMPT';
const PAYMENT_METRICS_BATCH_SIZE = 2_500;

function fingerprintCheckout(dto: CreateOrderDto): string {
  const canonical = JSON.stringify(dto, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return value;
    }
    return Object.fromEntries(
      Object.entries(value).sort(([left], [right]) => left.localeCompare(right)),
    );
  });
  return createHash('sha256').update(canonical).digest('hex');
}

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @Inject(ORDERS_REPOSITORY) private readonly repo: IOrdersRepository,
    private readonly eventEmitter: EventEmitter2,
    private readonly pricing: OrderPricingService,
    private readonly finalization: OrderFinalizationService,
    private readonly hiddenKitchenTickets: HiddenKitchenTicketsService,
    private readonly referenceResolver: OrderReferenceResolverService,
    private readonly tableAssignments: OrderTableAssignmentsService,
    private readonly cancellationAuthorization: OrderCancellationAuthorizationService,
    private readonly kitchens: KitchensService,
    private readonly prisma: PrismaService,
    @Optional()
    private readonly syncOutbox?: SyncOutboxWriterService,
  ) {}

  listTodayOrActive(
    now = new Date(),
    filters?: {
      driverId?: string;
      kitchenId?: string;
      limit?: number;
      deliveryOnly?: boolean;
    },
  ) {
    return this.repo.listTodayOrActive(now, filters);
  }

  listHistory(params: {
    startDate: Date;
    endDate: Date;
    page: number;
    pageSize: number;
    search?: string;
    paymentMethodId?: string;
    view?: 'all' | 'invoices';
    statuses?: OrderStatusDto[];
    driverId?: string;
    kitchenId?: string;
  }) {
    const maxRangeMs = 366 * 24 * 60 * 60 * 1000;
    if (
      Number.isNaN(params.startDate.getTime()) ||
      Number.isNaN(params.endDate.getTime()) ||
      params.endDate < params.startDate
    ) {
      throw new BadRequestException('El rango de fechas no es válido.');
    }
    if (params.endDate.getTime() - params.startDate.getTime() > maxRangeMs) {
      throw new BadRequestException(
        'El rango máximo para una consulta histórica es de 366 días.',
      );
    }
    return this.repo.listHistory(params);
  }

  listByDriverAndDate(driverId: string, startDate: Date, endDate: Date) {
    return this.repo.listByDriverAndDate(driverId, startDate, endDate);
  }

  async getHiddenKitchenTickets(): Promise<string[]> {
    return this.hiddenKitchenTickets.listTicketIds();
  }

  async addHiddenKitchenTickets(
    ticketIds: string[],
    user: AuthenticatedUser,
  ): Promise<void> {
    return this.hiddenKitchenTickets.hide(ticketIds, user.username);
  }

  async getHiddenOrderIds(): Promise<string[]> {
    return this.hiddenKitchenTickets.listHiddenOrderIds();
  }

  async addHiddenOrderIds(
    orderIds: string[],
    user: AuthenticatedUser,
  ): Promise<void> {
    return this.hiddenKitchenTickets.hideOrderIds(orderIds, user.username);
  }

  async getById(id: string) {
    const found = await this.repo.findById(id);
    if (!found) throw new NotFoundException('Orden no encontrada');
    return found;
  }

  async create(dto: CreateOrderDto, user?: AuthenticatedUser) {
    const attemptId =
      dto.id && CHECKOUT_ATTEMPT_ID.test(dto.id) ? dto.id : undefined;
    const attemptFingerprint = attemptId ? fingerprintCheckout(dto) : undefined;
    const paymentAttemptId = normalizePaymentAttemptId(dto.paymentAttemptId);
    const createPaymentFingerprint = paymentAttemptId
      ? computePaymentAttemptFingerprint({
          operation: 'CREATE_PAID',
          targetOrderId: dto.id ?? 'new-order',
          payments: dto.payments,
          items: dto.items,
          promotionSource: dto.promotionSource,
          promotionCode: dto.promotionCode,
          cuponId: dto.cuponId,
          discountId: dto.discountId,
          happyHourId: dto.happyHourId,
        })
      : undefined;

    if (paymentAttemptId && createPaymentFingerprint) {
      const priorAttempt = await lookupAndValidatePaymentAttempt(this.prisma, {
        attemptId: paymentAttemptId,
        expectedOperation: 'CREATE_PAID',
        targetOrderId: dto.id ?? 'new-order',
        requestFingerprint: createPaymentFingerprint,
      });
      if (priorAttempt) {
        return this.getById(priorAttempt.resultOrderId);
      }
    }
    if (dto.id) {
      const existingOrder = await this.repo.findById(dto.id);
      if (existingOrder) {
        if (attemptFingerprint) {
          return this.recoverCheckoutAttempt(
            existingOrder,
            attemptFingerprint,
            user,
            this.prisma,
          );
        }
        if (
          user?.id &&
          existingOrder.cashierId &&
          existingOrder.cashierId !== user.id &&
          user.role !== UserRoleDto.admin
        ) {
          throw new ConflictException(
            'Ya existe una orden registrada con ese identificador.',
          );
        }
        const targetStatus =
          dto.orderType === OrderTypeDto.delivery
            ? OrderStatusDto.pending
            : (dto.status ??
              (dto.payments?.length
                ? OrderStatusDto.paid
                : OrderStatusDto.pending));
        if (
          targetStatus === OrderStatusDto.paid &&
          existingOrder.status !== OrderStatusDto.paid
        ) {
          return this.finalize(
            existingOrder.id,
            {
              payments: dto.payments,
              customerId: dto.customerId,
              customerSnapshotName: dto.customerSnapshotName,
              customerPhone: dto.customerPhone,
              customerRuc: dto.customerRuc,
              customerAddress: dto.customerAddress,
              orderType: dto.orderType,
              promotionSource: dto.promotionSource,
              promotionCode: dto.promotionCode,
              cuponId: dto.cuponId,
              discountId: dto.discountId,
              happyHourId: dto.happyHourId,
              certificateSerials: dto.certificateSerials,
            },
            user,
          );
        }
        return existingOrder;
      }
    }
    if (dto.items.some((item) => isSplitBillOrderItem(item))) {
      throw new BadRequestException(
        'Los ítems de subcuenta solo pueden ser generados por el flujo de división de cuenta.',
      );
    }
    const resolvedPayments = await this.resolvePayments(dto.payments, user);
    const isDelivery = dto.orderType === OrderTypeDto.delivery;
    if (
      !isDelivery &&
      (dto.items.some(isDeliveryChargeOrderItem) ||
        dto.deliveryZoneId ||
        dto.deliveryFeeOverrideReason !== undefined)
    ) {
      throw new BadRequestException(
        'Solo los pedidos a domicilio pueden incluir tarifa de envío.',
      );
    }
    if (dto.driverId) {
      if (!isDelivery) {
        throw new BadRequestException(
          'Solo los pedidos a domicilio pueden tener motorizado.',
        );
      }
      const driver = await this.prisma.user.findUnique({
        where: { id: dto.driverId },
        select: { role: true, isActive: true },
      });
      if (!driver || !driver.isActive || driver.role !== UserRole.MOTORIZADO) {
        throw new BadRequestException(
          'El motorizado seleccionado no existe o no está activo.',
        );
      }
    }
    const status = isDelivery
      ? OrderStatusDto.pending
      : (dto.status ??
        (dto.payments?.length ? OrderStatusDto.paid : OrderStatusDto.pending));
    if (status === OrderStatusDto.paid) {
      this.assertCanFinalizeOrder(user, {
        orderType: dto.orderType,
        driverId: dto.driverId,
      });
    }
    const timestamp = new Date();
    const sendToKitchen =
      dto.isSentToKitchen ?? !(dto.linkedTables && dto.linkedTables.length > 0);

    const cashierSnapshotName = user?.username;
    const waiter = await this.resolveWaiterAssignment({
      waiterId: dto.waiterId,
      user,
      isTableOrder: Boolean(dto.linkedTables?.length),
    });
    const rawItems = dto.items.map((item) => {
      const mappedItem = {
        ...item,
        giftQuantity: item.giftQuantity ?? 0,
      };

      return requiresKitchenPreparation(mappedItem)
        ? mappedItem
        : {
            ...mappedItem,
            isSentToKitchen: false,
            sentAt: undefined,
            kitchenStatus: undefined,
          };
    });
    const items = await this.pricing.normalizeComboItems(rawItems);
    const promotion = await this.pricing.resolvePromotion(dto);
    const { items: calculatedItems, totals } =
      await this.pricing.calculateWithPrices(items, promotion);
    const delivery = isDelivery
      ? await this.validateNewDelivery(
          dto,
          calculatedItems,
          totals.discountAmount,
          user,
        )
      : undefined;
    const pricedItems = delivery?.items ?? calculatedItems;
    const { customerId, cashierId, shiftId } =
      await this.referenceResolver.resolve({
        customerId: dto.customerId,
        customerPhone: dto.customerPhone,
        cashierId: user?.id,
        cashierSnapshotName,
      });
    const certificateSerials = this.extractCertificateSerials(
      pricedItems,
      dto.certificateSerials,
    );
    const cuponId =
      promotion.source === 'coupon' ? promotion.cuponId : undefined;

    let savedOrder: OrderEntity;
    try {
      savedOrder = await this.runInTransactionIfAvailable(async (tx) => {
        if (attemptId) {
          if (!tx) throw new Error('El intento de cobro requiere una transacción.');
          await tx.$queryRaw`
            SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${attemptId}, 0))
          `;
        }
        if (paymentAttemptId && createPaymentFingerprint) {
          await acquirePaymentAttemptLockIfSupported(tx, paymentAttemptId);
          const priorAttemptInTx = await lookupAndValidatePaymentAttempt(
            tx ?? this.prisma,
            {
              attemptId: paymentAttemptId,
              expectedOperation: 'CREATE_PAID',
              targetOrderId: dto.id ?? 'new-order',
              requestFingerprint: createPaymentFingerprint,
            },
          );
          if (priorAttemptInTx) {
            const recovered = tx
              ? await this.repo.findById(priorAttemptInTx.resultOrderId, tx)
              : await this.repo.findById(priorAttemptInTx.resultOrderId);
            if (recovered) return recovered;
          }
        }
        if (status === OrderStatusDto.paid) {
          await assertExternalPaymentReferencesNotDuplicated(
            tx ?? this.prisma,
            {
              payments: resolvedPayments,
              allowedOrderIds: dto.id ? [dto.id] : [],
            },
          );
        }
        if (dto.id) {
          const existingInTx = await this.repo.findById(dto.id, tx);
          if (existingInTx) {
            if (attemptFingerprint && tx) {
              return this.recoverCheckoutAttempt(
                existingInTx,
                attemptFingerprint,
                user,
                tx,
              );
            }
            if (
              user?.id &&
              existingInTx.cashierId &&
              existingInTx.cashierId !== user.id &&
              user.role !== UserRoleDto.admin
            ) {
              throw new ConflictException(
                'Ya existe una orden registrada con ese identificador.',
              );
            }
            if (
              status === OrderStatusDto.paid &&
              existingInTx.status !== OrderStatusDto.paid
            ) {
              await this.finalization.finalize(
                existingInTx,
                {
                  payments: resolvedPayments,
                  customerSnapshotName: dto.customerSnapshotName,
                  customerRuc: dto.customerRuc,
                  customerAddress: dto.customerAddress,
                  orderType: dto.orderType,
                  subTotal: totals.subTotal,
                  taxAmount: totals.taxAmount,
                  discountAmount: totals.discountAmount,
                  finalTotal: totals.total,
                  cuponId,
                  discountId:
                    promotion.source === 'discount'
                      ? promotion.discountId
                      : undefined,
                  happyHourId:
                    promotion.source === 'happy-hour'
                      ? promotion.happyHourId
                      : undefined,
                  promotionSource: dto.promotionSource,
                  promotionCode: dto.promotionCode,
                  certificateSerials,
                },
                user ?? 'system',
                tx,
              );
              return (
                (await this.repo.findById(existingInTx.id, tx)) ?? existingInTx
              );
            }
            return existingInTx;
          }
        }
        await this.assertPendingBenefitsAvailable(
          {
            cuponId,
            certificateSerials,
            items: pricedItems,
          },
          tx,
        );

        const created = await this.repo.create(
          {
            id: dto.id,
            shiftId,
            customerId,
            items: pricedItems,
            subTotal: totals.subTotal,
            discountAmount: totals.discountAmount,
            taxAmount: totals.taxAmount,
            total: totals.total,
            timestamp,
            status:
              status === OrderStatusDto.paid ? OrderStatusDto.pending : status,
            customerSnapshotName:
              dto.customerSnapshotName ||
              (dto.customerPhone ? `Cliente ${dto.customerPhone}` : undefined),
            cashierId,
            cashierSnapshotName,
            waiterId: waiter?.id,
            waiterSnapshotName: waiter?.snapshotName,
            orderType: dto.orderType,
            customerAddress: dto.customerAddress,
            customerPhoneSnapshot: dto.customerPhone?.trim() || undefined,
            customerRucSnapshot: dto.customerRuc || undefined,
            linkedTables: dto.linkedTables,
            isSentToKitchen:
              sendToKitchen && pricedItems.some(requiresKitchenPreparation),
            cuponId,
            discountId:
              promotion.source === 'discount'
                ? promotion.discountId
                : undefined,
            happyHourId:
              promotion.source === 'happy-hour'
                ? promotion.happyHourId
                : undefined,
            driverId: dto.driverId,
            payments: resolvedPayments,
            customerTendered: dto.customerTendered,
            deliveryChange: dto.deliveryChange,
            certificateSerials,
          },
          tx,
        );

        if (attemptFingerprint && tx) {
          await tx.systemLog.create({
            data: {
              action: CHECKOUT_ATTEMPT_ACTION,
              user: user?.username ?? 'system',
              userId: user?.id,
              module: 'orders',
              entity: 'Order',
              entityId: created.id,
              metadata: { fingerprint: attemptFingerprint },
            },
          });
        }

        if (delivery && delivery.source !== 'configured' && user) {
          if (!tx)
            throw new Error('La auditoría de envío requiere una transacción.');
          const { items: _items, ...metadata } = delivery;
          await tx.systemLog.create({
            data: {
              user: user.username,
              userId: user.id,
              role: user.role,
              action:
                delivery.source === 'promotion'
                  ? 'Envío gratis por promoción'
                  : 'Tarifa manual de envío autorizada',
              details:
                delivery.overrideReason ?? 'Pedido elegible por consumo mínimo',
              module: 'orders',
              operation: 'delivery_fee',
              entity: 'Order',
              entityId: created.id,
              metadata,
            },
          });
        }
        if (status !== OrderStatusDto.paid) {
          return created;
        }

        await this.finalization.finalize(
          created,
          {
            payments: resolvedPayments,
            customerSnapshotName: dto.customerSnapshotName,
            customerAddress: dto.customerAddress,
            orderType: dto.orderType,
            subTotal: totals.subTotal,
            taxAmount: totals.taxAmount,
            discountAmount: totals.discountAmount,
            finalTotal: totals.total,
            cuponId,
            discountId:
              promotion.source === 'discount'
                ? promotion.discountId
                : undefined,
            happyHourId:
              promotion.source === 'happy-hour'
                ? promotion.happyHourId
                : undefined,
            promotionSource: dto.promotionSource,
            promotionCode: dto.promotionCode,
            certificateSerials,
          },
          user ?? 'system',
          tx,
        );
        const finalizedCreated =
          (await this.repo.findById(created.id, tx)) ?? created;
        if (paymentAttemptId && createPaymentFingerprint) {
          await recordPaymentAttemptIfSupported(tx ?? this.prisma, {
            attemptId: paymentAttemptId,
            operation: 'CREATE_PAID',
            targetOrderId: dto.id ?? 'new-order',
            resultOrderId: finalizedCreated.id,
            invoiceNumber: finalizedCreated.invoice?.invoiceNumber ?? null,
            actorUserId: user?.id ?? null,
            requestFingerprint: createPaymentFingerprint,
            payments: resolvedPayments,
          });
        }
        return finalizedCreated;
      });
    } catch (error) {
      if (status === OrderStatusDto.paid) {
        await this.finalization.persistTerminalCorrelativoStatusIfNeeded?.(
          error,
        );
      }
      throw error;
    }

    this.publishOrder(savedOrder, 'created');
    return savedOrder;
  }

  private async recoverCheckoutAttempt(
    order: OrderEntity,
    fingerprint: string,
    user: AuthenticatedUser | undefined,
    database: Prisma.TransactionClient,
  ): Promise<OrderEntity> {
    const attempt = await database.systemLog.findFirst({
      where: {
        action: CHECKOUT_ATTEMPT_ACTION,
        entity: 'Order',
        entityId: order.id,
      },
      select: { userId: true, metadata: true },
    });
    if (!attempt || attempt.userId !== (user?.id ?? null)) {
      throw new ConflictException('Ya existe una orden con ese identificador.');
    }
    const metadata = attempt.metadata;
    const matches =
      metadata !== null &&
      typeof metadata === 'object' &&
      !Array.isArray(metadata) &&
      metadata.fingerprint === fingerprint;
    if (!matches || order.status === OrderStatusDto.cancelled) {
      const reference = order.invoice?.invoiceNumber ?? order.id;
      throw new ConflictException({
        code: 'CHECKOUT_ATTEMPT_ALREADY_RECORDED',
        message: `La operación anterior ya está registrada (${reference}). Revisa el historial antes de confirmar el pedido actual.`,
      });
    }
    return order;
  }

  private async validateNewDelivery(
    dto: CreateOrderDto,
    items: CartItemEntity[],
    discount: number,
    user?: AuthenticatedUser,
  ) {
    if (!dto.customerAddress?.trim()) {
      throw new BadRequestException('Indica una dirección de entrega.');
    }
    const rules = await this.prisma.appConfig.findUnique({
      where: { id: DELIVERY_RULES_ID },
    });
    const prices = usesDeliveryZonePricing(rules?.data)
      ? null
      : await this.prisma.appConfig.findUnique({
          where: { id: DELIVERY_PRICES_ID },
        });
    const productsTotal = items.reduce((sum, item) => {
      if (
        isPackagingOrderItem(item) ||
        isDeliveryChargeOrderItem(item) ||
        isSplitBillOrderItem(item)
      )
        return sum;
      return sum + item.price * Math.max(0, item.quantity - item.giftQuantity);
    }, 0);
    return resolveDeliveryCharge({
      items,
      merchandiseTotal: Math.max(0, productsTotal - discount),
      rules: rules?.data,
      legacyPrices: prices?.data,
      zoneId: dto.deliveryZoneId,
      overrideReason: dto.deliveryFeeOverrideReason,
      user,
    });
  }

  async assignWaiter(
    id: string,
    waiterId: string,
    user: AuthenticatedUser,
  ): Promise<OrderEntity> {
    const existing = await this.getById(id);
    if (
      existing.status === OrderStatusDto.paid ||
      existing.status === OrderStatusDto.cancelled
    ) {
      throw new BadRequestException(
        'No se puede cambiar el mesero de una orden cobrada o anulada.',
      );
    }
    if (
      existing.orderType !== OrderTypeDto.local ||
      !Array.isArray(existing.linkedTables) ||
      existing.linkedTables.length === 0
    ) {
      throw new BadRequestException(
        'Solo las órdenes locales con mesas asignadas pueden tener un mesero.',
      );
    }

    const waiter = await this.resolveWaiterAssignment({
      waiterId,
      user,
      isTableOrder: true,
      isReassignment: true,
    });
    if (!waiter) {
      throw new BadRequestException('Debes seleccionar un mesero activo.');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await this.lockUnchangedSplitParent(tx, existing);
      const current = await this.repo.findById(id, tx);
      if (
        !current ||
        current.status !== existing.status ||
        current.orderType !== OrderTypeDto.local ||
        !current.linkedTables?.length
      ) {
        throw new ConflictException(
          'La orden cambió mientras se asignaba el mesero.',
        );
      }
      return this.repo.update(
        id,
        {
          waiterId: waiter.id,
          waiterSnapshotName: waiter.snapshotName,
        },
        tx,
      );
    });
    this.publishOrder(updated, 'updated');
    return updated;
  }

  private async resolveWaiterAssignment(params: {
    waiterId?: string;
    user?: AuthenticatedUser;
    isTableOrder: boolean;
    isReassignment?: boolean;
  }): Promise<{ id: string; snapshotName: string } | undefined> {
    const isWaiterUser = params.user?.role === UserRoleDto.mesero;
    if (
      isWaiterUser &&
      params.waiterId &&
      params.waiterId !== params.user?.id
    ) {
      throw new ForbiddenException(
        'Un mesero solo puede asignarse a sí mismo en una orden de mesa.',
      );
    }

    const requestedWaiterId =
      isWaiterUser && params.isTableOrder ? params.user?.id : params.waiterId;
    if (!requestedWaiterId) return undefined;
    if (!params.isTableOrder) {
      throw new BadRequestException(
        'Solo las órdenes de mesa pueden tener un mesero asignado.',
      );
    }

    const waiter = await this.prisma.user.findFirst({
      where: {
        id: requestedWaiterId,
        role: UserRole.MESERO,
        isActive: true,
      },
      select: { id: true, username: true, firstName: true, lastName: true },
    });
    if (!waiter) {
      throw new BadRequestException(
        'El mesero seleccionado no existe, no está activo o no tiene ese rol.',
      );
    }

    return {
      id: waiter.id,
      snapshotName:
        `${waiter.firstName} ${waiter.lastName}`.trim() || waiter.username,
    };
  }

  async updateStatus(
    id: string,
    dto: UpdateOrderStatusDto,
    user?: AuthenticatedUser,
  ) {
    const existing = await this.getById(id);
    const expectedUpdatedAtDate = dto.expectedUpdatedAt
      ? new Date(dto.expectedUpdatedAt)
      : undefined;
    if (
      expectedUpdatedAtDate &&
      (Number.isNaN(expectedUpdatedAtDate.getTime()) ||
        (existing.updatedAt &&
          existing.updatedAt.getTime() !== expectedUpdatedAtDate.getTime()))
    ) {
      throw new ConflictException(
        'La orden fue modificada desde otra estación. Recarga antes de actualizar su estado.',
      );
    }
    const wasReadyForPickup = this.isReadyForPickup(existing.items);
    const isFinal =
      existing.status === OrderStatusDto.paid ||
      existing.status === OrderStatusDto.cancelled;

    if (user?.role === UserRoleDto.cocinero) {
      if (
        dto.status === OrderStatusDto.paid ||
        dto.status === OrderStatusDto.cancelled
      ) {
        throw new ForbiddenException(
          'Los cocineros no tienen permiso para cobrar o cancelar órdenes.',
        );
      }

      if (!dto.sentAt || !dto.kitchenId) {
        throw new ForbiddenException(
          'El cocinero debe actualizar un producto de su cocina asignada.',
        );
      }

      const assignedKitchenId = await this.kitchens.getAssignedKitchenIdForDate(
        user.id,
      );
      if (assignedKitchenId !== dto.kitchenId) {
        throw new ForbiddenException(
          'No tienes acceso a esta cocina en el día de hoy.',
        );
      }

      const hasMatchingKitchenItem = existing.items.some((item) => {
        if (!requiresKitchenPreparation(item)) return false;
        if (dto.itemId !== undefined && item.id !== dto.itemId) return false;
        return (
          item.kitchenId === assignedKitchenId ||
          (item.isCombo &&
            Array.isArray(item.comboSelections) &&
            item.comboSelections.some(
              (sel) => sel.kitchenId === assignedKitchenId,
            ))
        );
      });
      if (!hasMatchingKitchenItem) {
        throw new ForbiddenException(
          'La orden no contiene productos pertenecientes a tu cocina asignada.',
        );
      }
    }

    if (user?.role === UserRoleDto.motorizado) {
      if (
        existing.orderType !== OrderTypeDto.delivery ||
        !existing.driverId ||
        existing.driverId !== user.id
      ) {
        throw new ForbiddenException(
          'Solo puedes actualizar pedidos de delivery asignados a tu usuario.',
        );
      }
      if (
        dto.status !== OrderStatusDto.delivered &&
        dto.status !== OrderStatusDto.paid
      ) {
        throw new ForbiddenException(
          'El motorizado solo puede marcar el pedido como entregado o cobrado.',
        );
      }
    }

    if (isFinal) {
      this.logger.debug('La orden ya se encuentra en estado final');
      // Permitir que las órdenes ya pagadas puedan ser anuladas o actualizadas por la cocina
      if (
        existing.status === OrderStatusDto.paid &&
        (dto.status === OrderStatusDto.cancelled ||
          dto.status === OrderStatusDto.preparing ||
          dto.status === OrderStatusDto.ready ||
          dto.status === OrderStatusDto.delivered)
      ) {
        this.logger.debug(
          'Actualización de cocina permitida para una orden pagada',
        );
        // Continuar
      } else {
        this.logger.debug(
          'Actualización ignorada porque la orden ya está finalizada',
        );
        return existing;
      }
    }

    let cancellationPolicy:
      | {
          config: VoidWastePolicyConfig;
          reason: CancellationReasonPolicy;
          wasPrepared: boolean;
          requiresSupervisor: boolean;
        }
      | undefined;
    let authorizerAdmin:
      | Awaited<ReturnType<OrderCancellationAuthorizationService['authorize']>>
      | undefined;

    if (dto.status === OrderStatusDto.cancelled) {
      if (existing.status === OrderStatusDto.paid && existing.shiftId) {
        const sourceShift = await this.prisma.shift.findUnique({
          where: { id: existing.shiftId },
          select: { status: true },
        });
        if (sourceShift?.status !== 'OPEN') {
          throw new BadRequestException(
            'No se puede anular una factura perteneciente a un turno cerrado.',
          );
        }
      }
      cancellationPolicy = await this.resolveCancellationPolicy(existing, dto);
      if (cancellationPolicy.requiresSupervisor) {
        authorizerAdmin = await this.cancellationAuthorization.authorize(
          dto.adminPin,
        );
      }
    }
    this.logger.debug(
      `updateStatus start id=${id}, status=${dto.status}, sentAt=${dto.sentAt}, existing=${existing.status}, isFinal=${isFinal}`,
    );

    if (dto.sentAt) {
      this.logger.debug(`Actualizando ticket de cocina sentAt=${dto.sentAt}`);
      if (
        dto.status === OrderStatusDto.paid ||
        dto.status === OrderStatusDto.cancelled
      ) {
        throw new BadRequestException('Status inválido para cocina');
      }

      const { updated, becameReady } = await this.runInTransactionIfAvailable(
        async (tx) => {
          let lockedStatus: string | undefined;
          if (typeof tx?.$queryRaw === 'function') {
            const lockedRows = await tx.$queryRaw<
              Array<{ status?: string; updatedAt?: Date }>
            >`
              SELECT status, "updatedAt" FROM "Order" WHERE id = ${id} FOR UPDATE
            `;
            const locked = lockedRows[0];
            if (!locked) {
              throw new NotFoundException('Orden no encontrada');
            }
            lockedStatus = locked.status;
            if (locked.status === 'CANCELLED') {
              throw new ConflictException(
                'La orden fue anulada desde otra estación.',
              );
            }
          }

          const kitchenParams = {
            orderId: id,
            sentAt: new Date(dto.sentAt!),
            kitchenStatus: dto.status as unknown as KitchenStatusDto,
            kitchenId: dto.kitchenId,
            itemId: dto.itemId,
          };
          if (tx) {
            await this.repo.updateItemsKitchenStatus(kitchenParams, tx);
          } else {
            await this.repo.updateItemsKitchenStatus(kitchenParams);
          }

          const reloaded =
            (tx ? await this.repo.findById(id, tx) : null) ??
            (await this.getById(id));

          const derived = this.deriveGlobalStatus(
            reloaded.items,
            reloaded.orderType,
          );
          const isCurrentlyPaidOrCancelled =
            reloaded.status === OrderStatusDto.paid ||
            reloaded.status === OrderStatusDto.cancelled ||
            lockedStatus === 'PAID' ||
            lockedStatus === 'CANCELLED' ||
            existing.status === OrderStatusDto.paid ||
            existing.status === OrderStatusDto.cancelled;
          const isConfirmedDelivery =
            reloaded.orderType === OrderTypeDto.delivery &&
            (reloaded.status === OrderStatusDto.delivered ||
              lockedStatus === 'DELIVERED' ||
              existing.status === OrderStatusDto.delivered ||
              Boolean(reloaded.deliveredAt || existing.deliveredAt));
          const nextGlobalStatus = isCurrentlyPaidOrCancelled
            ? reloaded.status === OrderStatusDto.cancelled ||
              lockedStatus === 'CANCELLED'
              ? OrderStatusDto.cancelled
              : OrderStatusDto.paid
            : isConfirmedDelivery
              ? OrderStatusDto.delivered
              : derived;
          this.logger.debug(`Estado global derivado: ${nextGlobalStatus}`);
          const becameReadyNow =
            !wasReadyForPickup && this.isReadyForPickup(reloaded.items);
          const kitchenReadyAt = becameReadyNow ? new Date() : undefined;
          const opData = {
            status: nextGlobalStatus,
            kitchenReadyAt,
          };
          const updatedAt = tx
            ? await this.repo.updateOperationalStatus(id, opData, tx)
            : await this.repo.updateOperationalStatus(id, opData);
          const updatedOrder: OrderEntity = {
            ...reloaded,
            status: nextGlobalStatus,
            updatedAt,
            ...(kitchenReadyAt ? { kitchenReadyAt } : {}),
          };
          return { updated: updatedOrder, becameReady: becameReadyNow };
        },
      );
      if (becameReady) {
        this.emitOrderReady(updated);
      }
      this.publishOrder(updated, 'updated', {
        previousDriverId: existing.driverId,
        previousKitchenIds: collectOrderKitchenIds(existing),
      });
      return updated;
    }

    let nextStatus = dto.status;
    if (
      existing.orderType === OrderTypeDto.delivery &&
      nextStatus === OrderStatusDto.delivered &&
      user?.role === UserRoleDto.cocinero
    ) {
      nextStatus =
        existing.status === OrderStatusDto.delivered ||
        Boolean(existing.deliveredAt)
          ? OrderStatusDto.delivered
          : OrderStatusDto.ready;
    }

    const isDeliveryCompletion =
      existing.orderType === OrderTypeDto.delivery &&
      nextStatus === OrderStatusDto.delivered;
    if (isDeliveryCompletion) {
      this.assertDeliveryPrepared(existing.items);
    }

    if (
      nextStatus === OrderStatusDto.paid &&
      existing.status !== OrderStatusDto.paid
    ) {
      this.assertCanFinalizeOrder(user, existing);
      assertPaymentsMatchTotal(existing.total, existing.payments);
      return this.finalize(
        id,
        {
          payments: existing.payments,
          expectedUpdatedAt: dto.expectedUpdatedAt,
        },
        user,
      );
    }

    const updateItemsKitchen =
      existing.orderType === OrderTypeDto.delivery &&
      (nextStatus === OrderStatusDto.delivered ||
        nextStatus === OrderStatusDto.paid)
        ? undefined
        : this.asKitchenStatusOrUndefined(nextStatus);
    this.logger.debug(
      `Actualizando items a kitchenStatus=${updateItemsKitchen}`,
    );

    const items = updateItemsKitchen
      ? existing.items.map((item) =>
          requiresKitchenPreparation(item)
            ? { ...item, kitchenStatus: updateItemsKitchen }
            : item,
        )
      : existing.items;

    const updateData: Parameters<IOrdersRepository['update']>[1] = {
      status:
        existing.status === OrderStatusDto.paid &&
        dto.status !== OrderStatusDto.cancelled
          ? OrderStatusDto.paid
          : nextStatus,
      items,
      operationalItemsOnly: true,
    };
    const becameReadyForPickup =
      !wasReadyForPickup && this.isReadyForPickup(items);
    if (becameReadyForPickup) {
      updateData.kitchenReadyAt = new Date();
    }
    if (
      existing.orderType === OrderTypeDto.delivery &&
      nextStatus === OrderStatusDto.delivered
    ) {
      updateData.deliveredAt = new Date();
    }

    let cancellationEvent:
      | {
          orderId: string;
          invoiceNum: string;
          cashierName: string;
          adminName: string;
          reasonStr: string;
        }
      | undefined;

    if (cancellationPolicy) {
      const note = dto.cancelReason?.trim();
      const reasonText = note
        ? `${cancellationPolicy.reason.label}: ${note}`
        : cancellationPolicy.reason.label;
      updateData.cancelReason = reasonText;
      updateData.cancellationReasonId = cancellationPolicy.reason.id;
      updateData.cancellationReasonLabel = cancellationPolicy.reason.label;
      updateData.cancellationCategory = cancellationPolicy.reason.category;
      updateData.cancellationCountsAsWaste =
        cancellationPolicy.reason.countsAsWaste ||
        cancellationPolicy.wasPrepared;
      updateData.cancellationWasPrepared = cancellationPolicy.wasPrepared;
      updateData.cancellationRequiresSupervisor =
        cancellationPolicy.requiresSupervisor;
      updateData.cancellationLossAmount = existing.total;
      updateData.cancelledById = authorizerAdmin?.id ?? user?.id;
      updateData.cancelledAt = new Date();
      updateData.certificateSerials = null;

      const cashierName = user
        ? `${user.firstName || ''} ${user.lastName || ''}`.trim()
        : 'Desconocido';
      const adminName = authorizerAdmin
        ? `${authorizerAdmin.firstName || ''} ${authorizerAdmin.lastName || ''}`.trim()
        : 'No requerido por la política';
      const reasonStr = reasonText;
      const invoiceNum = existing.invoice?.invoiceNumber
        ? `#${existing.invoice.invoiceNumber}`
        : 'Sin Factura';

      cancellationEvent = {
        orderId: existing.id,
        invoiceNum,
        cashierName,
        adminName,
        reasonStr,
      };
    }

    const shouldReversePaidBenefits =
      Boolean(cancellationPolicy) && existing.status === OrderStatusDto.paid;
    let splitRestore:
      | Awaited<ReturnType<OrdersService['prepareSplitCancellationRestore']>>
      | undefined;
    let restoredSplitParent: OrderEntity | undefined;
    const updated = cancellationPolicy
      ? await this.prisma.$transaction(async (tx) => {
          if (
            shouldReversePaidBenefits &&
            existing.parentOrderId &&
            existing.splitMode
          ) {
            splitRestore = await this.prepareSplitCancellationRestore(
              existing,
              tx,
            );
            if (splitRestore) {
              await this.lockUnchangedSplitParent(
                tx,
                splitRestore.parent,
                true,
              );
              updateData.cancellationLossAmount = 0;
              updateData.cancellationCountsAsWaste = false;
            }
          }
          const lockedChild = await tx.$queryRaw<
            Array<{ status: string; updatedAt?: Date }>
          >`
            SELECT status, "updatedAt" FROM "Order" WHERE id = ${id} FOR UPDATE
          `;
          if (
            lockedChild[0]?.status !== existing.status.toUpperCase() ||
            (expectedUpdatedAtDate &&
              lockedChild[0]?.updatedAt &&
              new Date(lockedChild[0].updatedAt).getTime() !==
                expectedUpdatedAtDate.getTime())
          ) {
            throw new ConflictException(
              'La factura cambió mientras se procesaba su anulación.',
            );
          }
          const paidSplitOrders = await tx.order.count({
            where: { parentOrderId: id, status: 'PAID' },
          });
          if (paidSplitOrders > 0) {
            throw new BadRequestException(
              'Debe anular primero las facturas de las subcuentas antes de anular la cuenta principal.',
            );
          }
          if (shouldReversePaidBenefits && existing.shiftId) {
            const shifts = await tx.$queryRaw<Array<{ status: string }>>`
              SELECT status FROM "Shift" WHERE id = ${existing.shiftId} FOR UPDATE
            `;
            if (shifts[0]?.status !== 'OPEN') {
              throw new ConflictException(
                'El turno fue cerrado mientras se procesaba la anulación.',
              );
            }
          }
          if (!shouldReversePaidBenefits)
            return this.repo.update(id, updateData, tx);
          if (splitRestore) {
            restoredSplitParent = await this.repo.update(
              splitRestore.parent.id,
              splitRestore.update,
              tx,
            );
          }
          await tx.certificado.updateMany({
            where: {
              redeemedOrderId: id,
              status: CertificadoStatus.ENTREGADO,
            },
            data: {
              status: CertificadoStatus.DISPONIBLE,
              redeemedAt: null,
              redeemedOrderId: null,
            },
          });
          if (existing.cuponId && existing.couponConsumptionRecorded) {
            const replacementSibling = existing.parentOrderId
              ? await tx.order.findFirst({
                  where: {
                    parentOrderId: existing.parentOrderId,
                    id: { not: existing.id },
                    status: 'PAID',
                    cuponId: existing.cuponId,
                  },
                  select: { id: true, couponConsumptionRecorded: true },
                })
              : null;
            if (replacementSibling) {
              if (!replacementSibling.couponConsumptionRecorded) {
                await tx.order.update({
                  where: { id: replacementSibling.id },
                  data: { couponConsumptionRecorded: true },
                });
                await this.syncOutbox?.recordOrderById(
                  tx,
                  replacementSibling.id,
                  'UPSERT',
                );
              }
            } else {
              await tx.cupon.updateMany({
                where: {
                  id: existing.cuponId,
                  currentUses: { gt: 0 },
                },
                data: {
                  currentUses: { decrement: 1 },
                },
              });
            }
          }
          return this.repo.update(id, updateData, tx);
        })
      : await this.runInTransactionIfAvailable(async (tx) => {
          if (typeof tx?.$queryRaw === 'function') {
            const lockedRows = await tx.$queryRaw<
              Array<{ status?: string; updatedAt?: Date }>
            >`
              SELECT status, "updatedAt" FROM "Order" WHERE id = ${id} FOR UPDATE
            `;
            const locked = lockedRows[0];
            if (!locked) {
              throw new NotFoundException('Orden no encontrada');
            }
            if (locked.status === 'CANCELLED') {
              throw new ConflictException(
                'La orden fue anulada desde otra estación.',
              );
            }
            if (isDeliveryCompletion) {
              const latest = await this.repo.findById(id, tx);
              if (!latest) throw new NotFoundException('Orden no encontrada');
              this.assertDeliveryPrepared(latest.items);
              if (
                user?.role === UserRoleDto.motorizado &&
                latest.driverId !== user.id
              ) {
                throw new ForbiddenException(
                  'La entrega ya no está asignada a tu usuario.',
                );
              }
              updateData.items = latest.items;
            } else if (
              tx &&
              locked.updatedAt instanceof Date &&
              existing.updatedAt instanceof Date &&
              locked.updatedAt.getTime() !== existing.updatedAt.getTime()
            ) {
              const latestOrder = await this.repo.findById(id, tx);
              if (latestOrder) {
                updateData.items = updateItemsKitchen
                  ? latestOrder.items.map((item) =>
                      requiresKitchenPreparation(item)
                        ? { ...item, kitchenStatus: updateItemsKitchen }
                        : item,
                    )
                  : latestOrder.items;
              }
            }
            if (locked.status === 'PAID') {
              updateData.status = OrderStatusDto.paid;
            }
          }
          return tx
            ? this.repo.update(id, updateData, tx)
            : this.repo.update(id, updateData);
        });
    if (restoredSplitParent) {
      this.publishOrder(restoredSplitParent, 'updated', {
        previousDriverId: splitRestore?.parent.driverId,
        previousKitchenIds: splitRestore
          ? collectOrderKitchenIds(splitRestore.parent)
          : undefined,
      });
    }
    if (cancellationEvent) {
      this.eventEmitter.emit('order.cancelled', cancellationEvent);
    }
    if (becameReadyForPickup) {
      this.emitOrderReady(updated);
    }
    this.publishOrder(updated, 'updated', {
      previousDriverId: existing.driverId,
      previousKitchenIds: collectOrderKitchenIds(existing),
    });
    return updated;
  }

  async startDelivery(id: string, user: AuthenticatedUser) {
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${id} FOR UPDATE`;
      const existing = await this.repo.findById(id, tx);
      if (!existing) throw new NotFoundException('Orden no encontrada');
      if (existing.status === OrderStatusDto.cancelled) {
        throw new BadRequestException(
          'No se puede iniciar la entrega de una orden anulada',
        );
      }
      if (existing.orderType !== OrderTypeDto.delivery) {
        throw new BadRequestException('La orden no corresponde a un delivery.');
      }
      if (
        user.role === UserRoleDto.motorizado &&
        (!existing.driverId || existing.driverId !== user.id)
      ) {
        throw new ForbiddenException(
          'Solo puedes iniciar la entrega de pedidos asignados a tu usuario.',
        );
      }
      if (existing.deliveryStartedAt) return existing;
      this.assertDeliveryPrepared(existing.items);

      return this.repo.update(
        id,
        {
          deliveryStartedAt: new Date(),
          deliverySlaAlertedAt: null,
        },
        tx,
      );
    });
    this.publishOrder(updated, 'updated');
    return updated;
  }

  async getSlaMetrics(daysInput = 30) {
    const days = Math.min(365, Math.max(1, Math.round(daysInput || 30)));
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const configRecord = await this.prisma.appConfig.findUnique({
      where: { id: SERVICE_SLA_CONFIG_ID },
      select: { data: true },
    });
    const config = normalizeServiceSlaConfig(
      configRecord?.data ?? DEFAULT_SERVICE_SLA_CONFIG,
    );
    const kitchen = { completed: 0, totalMinutes: 0, onTimeCount: 0 };
    const delivery = { completed: 0, totalMinutes: 0, onTimeCount: 0 };
    let cursor: string | undefined;
    while (true) {
      const orders = await this.prisma.order.findMany({
        where: {
          timestamp: { gte: since },
          status: { not: 'CANCELLED' },
        },
        orderBy: { id: 'asc' },
        take: 250,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: {
          id: true,
          timestamp: true,
          kitchenReadyAt: true,
          deliveryStartedAt: true,
          deliveredAt: true,
          items: {
            where: { isSentToKitchen: true, sentAt: { not: null } },
            select: { sentAt: true },
          },
        },
      });
      for (const order of orders) {
        if (order.kitchenReadyAt) {
          const firstSentAt = order.items.reduce<number | undefined>(
            (earliest, item) =>
              item.sentAt && (!earliest || item.sentAt.getTime() < earliest)
                ? item.sentAt.getTime()
                : earliest,
            undefined,
          );
          const minutes = Math.max(
            0,
            (order.kitchenReadyAt.getTime() -
              (firstSentAt ?? order.timestamp.getTime())) /
              60000,
          );
          kitchen.completed++;
          kitchen.totalMinutes += minutes;
          if (minutes < config.kitchenCriticalMinutes) kitchen.onTimeCount++;
        }
        if (order.deliveryStartedAt && order.deliveredAt) {
          const minutes = Math.max(
            0,
            (order.deliveredAt.getTime() - order.deliveryStartedAt.getTime()) /
              60000,
          );
          delivery.completed++;
          delivery.totalMinutes += minutes;
          if (minutes < config.deliveryMaxMinutes) delivery.onTimeCount++;
        }
      }
      if (orders.length < 250) break;
      cursor = orders[orders.length - 1].id;
    }
    const summarize = (metric: typeof kitchen) => ({
      completed: metric.completed,
      averageMinutes: metric.completed
        ? Math.round((metric.totalMinutes / metric.completed) * 10) / 10
        : 0,
      onTimeCount: metric.onTimeCount,
      onTimePercent: metric.completed
        ? Math.round((metric.onTimeCount / metric.completed) * 100)
        : 0,
    });

    return {
      days,
      config,
      kitchen: summarize(kitchen),
      delivery: summarize(delivery),
    };
  }

  async getCancellationMetrics(startDate: Date, endDate: Date) {
    if (
      Number.isNaN(startDate.getTime()) ||
      Number.isNaN(endDate.getTime()) ||
      endDate < startDate
    ) {
      throw new BadRequestException('El rango de fechas no es válido.');
    }

    const orders = await this.prisma.order.findMany({
      where: {
        status: 'CANCELLED',
        cancelledAt: { gte: startDate, lte: endDate },
      },
      orderBy: { cancelledAt: 'desc' },
      take: 5000,
      select: {
        id: true,
        invoiceNumber: true,
        cancelledAt: true,
        cancellationReasonId: true,
        cancellationReasonLabel: true,
        cancellationCategory: true,
        cancellationCountsAsWaste: true,
        cancellationWasPrepared: true,
        cancellationRequiresSupervisor: true,
        cancellationLossAmount: true,
        total: true,
        cashierSnapshotName: true,
      },
    });

    const categoryMap = new Map<
      string,
      { category: string; count: number; amount: number }
    >();
    const reasonMap = new Map<
      string,
      {
        reasonId: string;
        label: string;
        category: string;
        count: number;
        amount: number;
      }
    >();
    let totalAffectedAmount = 0;
    let totalWasteAmount = 0;

    const recent = orders.map((order) => {
      const amount = (order.cancellationLossAmount ?? order.total).toNumber();
      const category = order.cancellationCategory ?? 'OTHER';
      const reasonId = order.cancellationReasonId ?? 'legacy';
      const label = order.cancellationReasonLabel ?? 'Anulación anterior';
      totalAffectedAmount += amount;
      if (order.cancellationCountsAsWaste) totalWasteAmount += amount;

      const categoryEntry = categoryMap.get(category) ?? {
        category,
        count: 0,
        amount: 0,
      };
      categoryEntry.count += 1;
      categoryEntry.amount += amount;
      categoryMap.set(category, categoryEntry);

      const reasonEntry = reasonMap.get(reasonId) ?? {
        reasonId,
        label,
        category,
        count: 0,
        amount: 0,
      };
      reasonEntry.count += 1;
      reasonEntry.amount += amount;
      reasonMap.set(reasonId, reasonEntry);

      return {
        orderId: order.id,
        invoiceNumber: order.invoiceNumber,
        cancelledAt: order.cancelledAt?.toISOString(),
        reasonId,
        reasonLabel: label,
        category,
        amount,
        countsAsWaste: order.cancellationCountsAsWaste,
        wasPrepared: order.cancellationWasPrepared,
        requiredSupervisor: order.cancellationRequiresSupervisor,
        cashierName: order.cashierSnapshotName,
      };
    });

    return {
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
      totalCancelledOrders: orders.length,
      totalAffectedAmount: Math.round(totalAffectedAmount * 100) / 100,
      totalWasteAmount: Math.round(totalWasteAmount * 100) / 100,
      byCategory: [...categoryMap.values()].sort((a, b) => b.amount - a.amount),
      byReason: [...reasonMap.values()].sort((a, b) => b.amount - a.amount),
      recent: recent.slice(0, 100),
    };
  }

  async getPaymentMetrics(startDate: Date, endDate: Date) {
    if (
      Number.isNaN(startDate.getTime()) ||
      Number.isNaN(endDate.getTime()) ||
      endDate < startDate
    ) {
      throw new BadRequestException('El rango de fechas no es válido.');
    }
    const groups = new Map<
      string,
      {
        methodId: string;
        name: string;
        type: string;
        currency: string;
        transactionCount: number;
        referencedCount: number;
        grossAmount: Prisma.Decimal;
        commissionAmount: Prisma.Decimal;
        grossAmountNio: Prisma.Decimal;
        commissionAmountNio: Prisma.Decimal;
      }
    >();

    const zero = new Prisma.Decimal(0);
    let transactionCount = 0;
    let totalGross = zero;
    let totalCommission = zero;
    await this.prisma.$transaction(
      async (tx) => {
        let lastPaymentId: number | undefined;
        while (true) {
          const payments = await tx.payment.findMany({
            where: {
              ...(lastPaymentId === undefined
                ? {}
                : { id: { gt: lastPaymentId } }),
              order: {
                status: 'PAID',
                OR: [
                  { paidAt: { gte: startDate, lte: endDate } },
                  {
                    paidAt: null,
                    timestamp: { gte: startDate, lte: endDate },
                  },
                ],
              },
            },
            orderBy: { id: 'asc' },
            take: PAYMENT_METRICS_BATCH_SIZE,
            select: {
              id: true,
              method: true,
              amount: true,
              methodConfigId: true,
              methodSnapshotName: true,
              methodType: true,
              currency: true,
              commissionRate: true,
              commissionAmount: true,
              originalAmount: true,
              exchangeRate: true,
              reference: true,
            },
          });

          for (const payment of payments) {
            const methodId = payment.methodConfigId || `legacy-${payment.method}`;
            const type = payment.methodType || payment.method;
            const currency = payment.currency || 'NIO';
            const key = JSON.stringify([methodId, currency, type]);
            const gross = payment.amount;
            const commission =
              payment.commissionAmount ??
              gross
                .mul(payment.commissionRate ?? 0)
                .div(100)
                .toDecimalPlaces(2);
            const exchangeRate = Prisma.Decimal.max(
              '0.0001',
              payment.exchangeRate ?? 1,
            );
            const originalGross =
              payment.originalAmount ??
              (currency === 'USD' ? gross.div(exchangeRate) : gross);
            const originalCommission =
              currency === 'USD' ? commission.div(exchangeRate) : commission;
            const group = groups.get(key) ?? {
              methodId,
              name: payment.methodSnapshotName ?? payment.method,
              type,
              currency,
              transactionCount: 0,
              referencedCount: 0,
              grossAmount: zero,
              commissionAmount: zero,
              grossAmountNio: zero,
              commissionAmountNio: zero,
            };
            group.transactionCount += 1;
            if (payment.reference) group.referencedCount += 1;
            group.grossAmount = group.grossAmount.add(originalGross);
            group.commissionAmount =
              group.commissionAmount.add(originalCommission);
            group.grossAmountNio = group.grossAmountNio.add(gross);
            group.commissionAmountNio =
              group.commissionAmountNio.add(commission);
            groups.set(key, group);

            totalGross = totalGross.add(gross);
            totalCommission = totalCommission.add(commission);
            transactionCount += 1;
          }

          if (payments.length < PAYMENT_METRICS_BATCH_SIZE) break;
          lastPaymentId = payments[payments.length - 1].id;
        }
      },
      { isolationLevel: 'RepeatableRead', timeout: 60_000 },
    );

    const round = (value: Prisma.Decimal) => value.toDecimalPlaces(2).toNumber();
    const breakdown = [...groups.values()]
      .map((group) => ({
        ...group,
        grossAmount: round(group.grossAmount),
        commissionAmount: round(group.commissionAmount),
        netAmount: round(group.grossAmount.sub(group.commissionAmount)),
        grossAmountNio: round(group.grossAmountNio),
        commissionAmountNio: round(group.commissionAmountNio),
        netAmountNio: round(group.grossAmountNio.sub(group.commissionAmountNio)),
      }))
      .sort((a, b) => b.grossAmountNio - a.grossAmountNio);
    return {
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
      transactionCount,
      grossAmount: round(totalGross),
      commissionAmount: round(totalCommission),
      netAmount: round(totalGross.sub(totalCommission)),
      breakdown,
    };
  }

  async updateTables(id: string, tableIds: string[]) {
    const affectedOrderIds = await this.tableAssignments.replace(id, tableIds);
    const affectedOrders = await Promise.all(
      affectedOrderIds.map((orderId) => this.getById(orderId)),
    );
    affectedOrders.forEach((order) => this.publishOrder(order, 'updated'));

    const updated = affectedOrders.find((order) => order.id === id);
    if (!updated) throw new NotFoundException('Orden no encontrada');
    return updated;
  }

  async updateItems(id: string, dto: UpdateOrderItemsDto) {
    const existing = await this.getById(id);
    if (existing.status === OrderStatusDto.cancelled) {
      throw new BadRequestException(
        'No se pueden modificar los productos de una orden anulada.',
      );
    }
    const existingItemIds = new Set(
      existing.items.flatMap((item) =>
        typeof item.id === 'number' ? [item.id] : [],
      ),
    );
    const wasReadyForPickup = this.isReadyForPickup(existing.items);
    const isFinal = existing.status === OrderStatusDto.paid;

    const seenItemIds = new Set<number>();
    const rawItems: CartItemEntity[] = dto.items.map((item) => {
      let resolvedId: number | undefined;
      if (
        item.id !== undefined &&
        existingItemIds.has(item.id) &&
        !seenItemIds.has(item.id)
      ) {
        resolvedId = item.id;
        seenItemIds.add(item.id);
      }
      const mappedItem: CartItemEntity = {
        ...item,
        id: resolvedId,
        giftQuantity: item.giftQuantity ?? 0,
      };

      return requiresKitchenPreparation(mappedItem)
        ? mappedItem
        : {
            ...mappedItem,
            isSentToKitchen: false,
            sentAt: undefined,
            kitchenStatus: undefined,
          };
    });
    this.assertSplitBillCreditsUnchanged(existing.items, rawItems);
    const existingDeliveryCharges = existing.items.filter(
      isDeliveryChargeOrderItem,
    );
    const incomingDeliveryCharges = rawItems.filter(isDeliveryChargeOrderItem);
    if (
      existingDeliveryCharges.length !== incomingDeliveryCharges.length ||
      existingDeliveryCharges.some((charge, index) => {
        const incoming = incomingDeliveryCharges[index];
        return (
          Math.round(charge.price * 100) !== Math.round(incoming.price * 100) ||
          !this.isCommerciallySameOrderItem(charge, incoming)
        );
      })
    ) {
      throw new BadRequestException(
        'La tarifa ya registrada no se puede modificar desde la edición de productos.',
      );
    }

    if (isFinal) {
      if (!dto.expectedUpdatedAt) {
        throw new ConflictException(
          'Recarga la orden antes de actualizar su estado de cocina.',
        );
      }
      const expectedUpdatedAt = new Date(dto.expectedUpdatedAt);
      const { updated, lockedItems, wasReady } = await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${id} FOR UPDATE`;
          const current = await this.repo.findById(id, tx);
          if (!current || current.status !== OrderStatusDto.paid) {
            throw new ConflictException(
              'La orden cambió mientras se actualizaba la cocina.',
            );
          }
          if (current.updatedAt?.getTime() !== expectedUpdatedAt.getTime()) {
            throw new ConflictException(
              'La orden fue actualizada por otra estación. Recarga e intenta de nuevo.',
            );
          }
          this.assertSplitBillCreditsUnchanged(current.items, rawItems);
          const lockedItems = this.mergePaidOrderOperationalItems(
            current.items,
            rawItems,
          );
          const updated = await this.repo.update(
            id,
            {
              items: lockedItems,
              total: current.total,
              subTotal: current.subTotal ?? null,
              discountAmount: current.discountAmount ?? null,
              taxAmount: current.taxAmount ?? null,
              cuponId: current.cuponId ?? null,
              discountId: current.discountId ?? null,
              happyHourId: current.happyHourId ?? null,
              status: current.status,
              isSentToKitchen:
                (dto.isSentToKitchen ?? current.isSentToKitchen) &&
                lockedItems.some(requiresKitchenPreparation),
              certificateSerials: null,
            },
            tx,
          );
          return {
            updated,
            lockedItems,
            wasReady: this.isReadyForPickup(current.items),
          };
        },
      );
      if (
        existing.status === OrderStatusDto.paid &&
        !wasReady &&
        this.isReadyForPickup(lockedItems)
      ) {
        this.emitOrderReady(updated);
      }
      this.publishOrder(updated, 'updated', {
        previousDriverId: existing.driverId,
        previousKitchenIds: collectOrderKitchenIds(existing),
      });
      return updated;
    }

    const expectedUpdatedAtDate = dto.expectedUpdatedAt
      ? new Date(dto.expectedUpdatedAt)
      : undefined;
    if (
      expectedUpdatedAtDate &&
      (Number.isNaN(expectedUpdatedAtDate.getTime()) ||
        (existing.updatedAt &&
          existing.updatedAt.getTime() !== expectedUpdatedAtDate.getTime()))
    ) {
      throw new ConflictException({
        code: 'ORDER_VERSION_CONFLICT',
        message:
          'La orden fue modificada por otra terminal. Actualiza la orden e inténtalo nuevamente.',
      });
    }

    const mappedItems = await this.pricing.normalizeComboItems(rawItems);
    const nextStatus = this.deriveGlobalStatus(mappedItems, existing.orderType);

    const becameReadyForPickup =
      !wasReadyForPickup && this.isReadyForPickup(mappedItems);

    const promotion = await this.pricing.resolvePromotion(
      dto,
      {
        cuponId: existing.cuponId,
        discountId: existing.discountId,
        happyHourId: existing.happyHourId,
      },
      existing.timestamp,
    );
    const splitFamily = await getSplitFamilyState(this.prisma, {
      orderId: id,
      items: existing.items,
      cuponId: promotion.source === 'coupon' ? promotion.cuponId : null,
    });
    const sameStoredPromotion = isSameStoredPromotion(existing, promotion);
    const preserveSplitDiscountForConsumedCoupon =
      splitFamily.hasSplitHistory &&
      splitFamily.couponAlreadyConsumedBySplit &&
      sameStoredPromotion &&
      typeof existing.discountAmount === 'number' &&
      existing.discountAmount >= 0;

    let pricedItems: CartItemEntity[];
    let totals: {
      subTotal: number;
      discountAmount: number;
      taxAmount: number;
      total: number;
    };
    if (preserveSplitDiscountForConsumedCoupon) {
      const preserved = await this.pricing.calculateWithPrices(
        mappedItems,
        promotion,
        existing.discountAmount ?? 0,
      );
      pricedItems = preserved.items;
      totals = preserved.totals;
    } else {
      const unadjusted = await this.pricing.calculateWithPrices(
        mappedItems,
        promotion,
      );
      const hasSplitAdjustedDiscount =
        dto.discountAmount !== undefined &&
        typeof existing.discountAmount === 'number' &&
        Math.abs(dto.discountAmount - existing.discountAmount) < 0.01 &&
        isSplitDiscountAdjustmentCandidate({
          hasSplitHistory: splitFamily.hasSplitHistory,
          sameStoredPromotion,
          storedDiscountAmount: existing.discountAmount,
          promotion,
          calculatedDiscountAmount: unadjusted.totals.discountAmount,
        });
      const recalculated = hasSplitAdjustedDiscount
        ? await this.pricing.applyDiscountOverride(
            unadjusted,
            existing.discountAmount ?? 0,
          )
        : unadjusted;
      pricedItems = recalculated.items;
      totals = recalculated.totals;
    }
    const certificateSerials = this.extractCertificateSerials(
      pricedItems,
      dto.certificateSerials,
    );
    const cuponId = promotion.source === 'coupon' ? promotion.cuponId : null;

    const updated = await this.runInTransactionIfAvailable(async (tx) => {
      if (typeof tx?.$queryRaw === 'function') {
        const lockedRows = await tx.$queryRaw<
          Array<{ id: string; status?: string; updatedAt?: Date }>
        >`
          SELECT id, status, "updatedAt"
          FROM "Order"
          WHERE id = ${id}
          FOR UPDATE
        `;
        const locked = lockedRows[0];
        if (!locked) {
          throw new NotFoundException('Orden no encontrada');
        }
        if (locked.status === 'PAID' || locked.status === 'CANCELLED') {
          throw new ConflictException(
            'La orden fue cobrada o anulada mientras se editaba.',
          );
        }
        if (
          (expectedUpdatedAtDate &&
            locked.updatedAt instanceof Date &&
            locked.updatedAt.getTime() !== expectedUpdatedAtDate.getTime()) ||
          (existing.updatedAt &&
            locked.updatedAt instanceof Date &&
            locked.updatedAt.getTime() !== existing.updatedAt.getTime())
        ) {
          throw new ConflictException({
            code: 'ORDER_VERSION_CONFLICT',
            message:
              'La orden fue modificada por otra terminal. Actualiza la orden e inténtalo nuevamente.',
          });
        }
      }

      await this.assertPendingBenefitsAvailable(
        {
          cuponId: splitFamily.couponAlreadyConsumedBySplit
            ? undefined
            : (cuponId ?? undefined),
          certificateSerials,
          excludeOrderId: id,
          items: pricedItems,
        },
        tx,
      );

      return this.repo.update(
        id,
        {
          items: pricedItems,
          total: totals.total,
          subTotal: totals.subTotal,
          discountAmount: totals.discountAmount,
          taxAmount: totals.taxAmount,
          cuponId,
          discountId:
            promotion.source === 'discount' ? promotion.discountId : null,
          happyHourId:
            promotion.source === 'happy-hour' ? promotion.happyHourId : null,
          status: nextStatus,
          isSentToKitchen:
            dto.isSentToKitchen === undefined
              ? undefined
              : dto.isSentToKitchen &&
                pricedItems.some(requiresKitchenPreparation),
          certificateSerials,
        },
        tx,
      );
    });
    if (becameReadyForPickup) {
      this.emitOrderReady(updated);
    }
    this.publishOrder(updated, 'updated', {
      previousDriverId: existing.driverId,
      previousKitchenIds: collectOrderKitchenIds(existing),
    });
    return updated;
  }

  private assertCanFinalizeOrder(
    user?: AuthenticatedUser | string,
    order?: Pick<OrderEntity, 'orderType' | 'driverId'>,
  ): void {
    if (!user || typeof user === 'string') {
      return;
    }

    if (user.role === UserRoleDto.cocinero) {
      throw new ForbiddenException(
        'Los cocineros no tienen permiso para cobrar o facturar órdenes.',
      );
    }

    if (
      Array.isArray(user.permissions) &&
      !user.permissions.includes('orders.finalize')
    ) {
      throw new ForbiddenException(
        'No tienes permiso para cobrar o finalizar órdenes.',
      );
    }

    if (user.role === UserRoleDto.motorizado && order) {
      if (
        order.orderType !== OrderTypeDto.delivery ||
        !order.driverId ||
        order.driverId !== user.id
      ) {
        throw new ForbiddenException(
          'Solo puedes finalizar pedidos de delivery asignados a tu usuario.',
        );
      }
    }
  }

  async finalize(
    id: string,
    dto: FinalizeOrderDto,
    user?: AuthenticatedUser | string,
    publishEvent = true,
  ) {
    const existing = await this.getById(id);
    this.assertCanFinalizeOrder(user, existing);
    const actingUser = typeof user === 'string' ? undefined : user;
    const paymentAttemptId = normalizePaymentAttemptId(dto.paymentAttemptId);
    const finalizeAttemptFingerprint = paymentAttemptId
      ? computePaymentAttemptFingerprint({
          operation: 'FINALIZE',
          targetOrderId: id,
          payments: dto.payments ?? existing.payments,
          promotionSource: dto.promotionSource,
          promotionCode: dto.promotionCode,
          cuponId: dto.cuponId,
          discountId: dto.discountId,
          happyHourId: dto.happyHourId,
        })
      : undefined;

    if (paymentAttemptId && finalizeAttemptFingerprint) {
      const priorAttempt = await lookupAndValidatePaymentAttempt(this.prisma, {
        attemptId: paymentAttemptId,
        expectedOperation: 'FINALIZE',
        targetOrderId: id,
        requestFingerprint: finalizeAttemptFingerprint,
      });
      if (priorAttempt) {
        return this.getById(priorAttempt.resultOrderId);
      }
    }

    if (
      dto.orderType &&
      dto.orderType !== existing.orderType &&
      (dto.orderType === OrderTypeDto.delivery ||
        existing.orderType === OrderTypeDto.delivery)
    ) {
      throw new BadRequestException(
        'El tipo de pedido a domicilio se define al crear la orden.',
      );
    }
    if (
      dto.expectedUpdatedAt &&
      existing.updatedAt?.getTime() !==
        new Date(dto.expectedUpdatedAt).getTime()
    ) {
      throw new ConflictException(
        'La orden cambió. Actualiza el pedido antes de cobrar.',
      );
    }
    if (existing.status === OrderStatusDto.paid) return existing;
    if (existing.status === OrderStatusDto.cancelled) {
      throw new BadRequestException(
        'No se puede cobrar ni facturar una orden anulada.',
      );
    }

    const certificateSerials = this.extractCertificateSerials(
      existing.items,
      dto.certificateSerials ?? existing.certificateSerials,
    );
    const effectiveCuponId =
      dto.promotionSource &&
      dto.promotionSource !== OrderPromotionSourceDto.coupon
        ? undefined
        : (dto.cuponId ?? existing.cuponId);
    const splitFamily = await getSplitFamilyState(this.prisma, {
      orderId: id,
      items: existing.items,
      cuponId: effectiveCuponId ?? null,
    });
    await this.assertPendingBenefitsAvailable({
      cuponId: splitFamily.couponAlreadyConsumedBySplit
        ? undefined
        : effectiveCuponId,
      certificateSerials,
      excludeOrderId: id,
      items: existing.items,
    });

    const { customerId } =
      dto.customerId || dto.customerPhone
        ? await this.referenceResolver.resolve({
            customerId: dto.customerId ?? existing.customerId,
            customerPhone: dto.customerPhone ?? existing.customerPhone,
          })
        : { customerId: existing.customerId };

    const resolvedPayments = await this.resolvePayments(
      dto.payments,
      actingUser,
    );
    await assertExternalPaymentReferencesNotDuplicated(this.prisma, {
      payments: resolvedPayments ?? existing.payments,
      allowedOrderIds: [id],
    });

    const finalizePayload: FinalizeOrderDto = {
      ...dto,
      ...(customerId ? { customerId } : {}),
      ...(resolvedPayments ? { payments: resolvedPayments } : {}),
      ...(certificateSerials.length > 0 ? { certificateSerials } : {}),
    };

    if (
      paymentAttemptId &&
      finalizeAttemptFingerprint &&
      typeof this.prisma?.$transaction === 'function'
    ) {
      let recoveredFromTx = false;
      try {
        await this.prisma.$transaction(async (tx) => {
          await acquirePaymentAttemptLockIfSupported(tx, paymentAttemptId);
          const priorInTx = await lookupAndValidatePaymentAttempt(tx, {
            attemptId: paymentAttemptId,
            expectedOperation: 'FINALIZE',
            targetOrderId: id,
            requestFingerprint: finalizeAttemptFingerprint,
          });
          if (priorInTx) {
            recoveredFromTx = true;
            return;
          }
          await assertExternalPaymentReferencesNotDuplicated(tx, {
            payments: resolvedPayments ?? existing.payments,
            allowedOrderIds: [id],
          });
          await this.finalization.finalize(existing, finalizePayload, user, tx);
          const finalizedInTx = await this.repo.findById(id, tx);
          await recordPaymentAttemptIfSupported(tx, {
            attemptId: paymentAttemptId,
            operation: 'FINALIZE',
            targetOrderId: id,
            resultOrderId: id,
            invoiceNumber: finalizedInTx?.invoice?.invoiceNumber ?? null,
            actorUserId: actingUser?.id ?? null,
            requestFingerprint: finalizeAttemptFingerprint,
            payments: resolvedPayments ?? existing.payments,
          });
        });
      } catch (error) {
        await this.finalization.persistTerminalCorrelativoStatusIfNeeded?.(
          error,
        );
        throw error;
      }
      const finalized = await this.getById(id);
      if (publishEvent && !recoveredFromTx) {
        this.publishOrder(finalized, 'updated', {
          previousDriverId: existing.driverId,
          previousKitchenIds: collectOrderKitchenIds(existing),
        });
      }
      return finalized;
    }

    await this.finalization.finalize(existing, finalizePayload, user);
    const finalized = await this.getById(id);
    if (publishEvent) {
      this.publishOrder(finalized, 'updated', {
        previousDriverId: existing.driverId,
        previousKitchenIds: collectOrderKitchenIds(existing),
      });
    }
    return finalized;
  }

  async splitCheckout(
    id: string,
    dto: SplitOrderCheckoutDto,
    user?: AuthenticatedUser,
  ): Promise<{ paidOrder: OrderEntity; parentOrder: OrderEntity }> {
    if (user?.role === UserRoleDto.cocinero) {
      throw new ForbiddenException('Los cocineros no pueden facturar órdenes.');
    }
    if (user?.role === UserRoleDto.motorizado) {
      throw new ForbiddenException(
        'Los motorizados no pueden dividir cuentas.',
      );
    }

    const existing = await this.getById(id);
    this.assertCanFinalizeOrder(user, existing);
    const splitAttemptId = normalizePaymentAttemptId(dto.paymentAttemptId);
    const splitAttemptFingerprint = splitAttemptId
      ? computePaymentAttemptFingerprint({
          operation: 'SPLIT_CHECKOUT',
          targetOrderId: id,
          payments: dto.payments,
          mode: dto.mode,
          accountName: dto.accountName,
          subAccountAmount: dto.subAccountAmount,
          items: dto.items,
          promotionSource: dto.promotionSource,
          promotionCode: dto.promotionCode,
          cuponId: dto.cuponId,
          discountId: dto.discountId,
          happyHourId: dto.happyHourId,
        })
      : undefined;

    if (splitAttemptId && splitAttemptFingerprint) {
      const priorAttempt = await lookupAndValidatePaymentAttempt(this.prisma, {
        attemptId: splitAttemptId,
        expectedOperation: 'SPLIT_CHECKOUT',
        targetOrderId: id,
        requestFingerprint: splitAttemptFingerprint,
      });
      if (priorAttempt) {
        const [paidOrderRecovered, parentOrderRecovered] = await Promise.all([
          this.getById(priorAttempt.resultOrderId),
          this.getById(priorAttempt.parentOrderId ?? id),
        ]);
        return {
          paidOrder: paidOrderRecovered,
          parentOrder: parentOrderRecovered,
        };
      }
    }
    if (
      dto.orderType &&
      dto.orderType !== existing.orderType &&
      (dto.orderType === OrderTypeDto.delivery ||
        existing.orderType === OrderTypeDto.delivery)
    ) {
      throw new BadRequestException(
        'El tipo de pedido a domicilio se define al crear la orden.',
      );
    }
    if (
      dto.expectedUpdatedAt &&
      existing.updatedAt?.getTime() !==
        new Date(dto.expectedUpdatedAt).getTime()
    ) {
      throw new ConflictException(
        'La orden cambió. Actualiza la mesa antes de dividir la cuenta.',
      );
    }
    if (
      existing.status === OrderStatusDto.paid ||
      existing.status === OrderStatusDto.cancelled
    ) {
      throw new BadRequestException('La orden ya fue cobrada o anulada.');
    }
    if (
      dto.mode === 'items' &&
      existing.items.some(isSplitBillCreditOrderItem)
    ) {
      throw new BadRequestException(
        'No se puede cambiar a división por productos después de registrar abonos por monto.',
      );
    }

    if (!dto.payments?.length) {
      throw new BadRequestException(
        'Debe especificar al menos un método de pago para cobrar la subcuenta.',
      );
    }

    const supplementalRawItems: CartItemEntity[] = [];
    const parentSupplementalSelections: CartItemEntity[] = [];
    const coreSubRawItems: CartItemEntity[] = [];
    for (const rawItem of dto.items) {
      const mapped: CartItemEntity = {
        ...rawItem,
        giftQuantity: rawItem.giftQuantity ?? 0,
      };
      if (isSplitSupplementalItem(mapped)) {
        if (dto.mode === 'items' && mapped.id !== undefined) {
          parentSupplementalSelections.push(mapped);
          continue;
        }
        supplementalRawItems.push({
          ...mapped,
          id: undefined,
          splitTransferredFromParent: false,
          isSentToKitchen: false,
          sentAt: undefined,
          kitchenStatus: undefined,
        });
      } else {
        coreSubRawItems.push(mapped);
      }
    }

    if (coreSubRawItems.length === 0) {
      throw new BadRequestException(
        'La subcuenta debe incluir al menos un ítem a cobrar.',
      );
    }

    const nowMs = Date.now();
    let remainingParentItems: CartItemEntity[] = [];
    let childRawItems: CartItemEntity[] = [];
    let settlesSplit = false;

    if (dto.mode === 'items') {
      const subtracted = this.subtractSubAccountItems(
        existing.items,
        [...coreSubRawItems, ...parentSupplementalSelections],
        nowMs,
      );
      remainingParentItems = subtracted.remainingParentItems;
      const hasRemainingProductItems = remainingParentItems.some(
        (item) =>
          !isSplitBillOrderItem(item) &&
          !isSplitSupplementalItem(item) &&
          item.quantity > 0,
      );
      settlesSplit = !hasRemainingProductItems;
      const remainingSupplementalItems = settlesSplit
        ? remainingParentItems.filter(isSplitSupplementalItem).map((item) => ({
            ...item,
            splitTransferredFromParent: true,
          }))
        : [];
      childRawItems = [
        ...subtracted.matchedCoreItems,
        ...remainingSupplementalItems,
      ];
      if (settlesSplit) remainingParentItems = [];
    } else {
      if (
        coreSubRawItems.length !== 1 ||
        !isSplitBillPartialPaymentItem(coreSubRawItems[0])
      ) {
        throw new BadRequestException(
          'La subcuenta por monto debe contener únicamente su ítem de pago parcial.',
        );
      }
      if (dto.subAccountAmount === undefined) {
        throw new BadRequestException(
          'Debe especificar el monto de la subcuenta.',
        );
      }
      const coreTotals = await this.pricing.calculate(coreSubRawItems, {
        source: 'none',
      });
      const subBaseSubtotal = Number(coreTotals.subTotal.toFixed(2));
      const authoritativeSubAccountAmount = Number(coreTotals.total.toFixed(2));
      if (subBaseSubtotal <= 0 || authoritativeSubAccountAmount <= 0) {
        throw new BadRequestException(
          'El monto de la subcuenta debe ser mayor a cero.',
        );
      }
      if (
        Math.abs(
          Math.round(authoritativeSubAccountAmount * 100) -
            Math.round(dto.subAccountAmount * 100),
        ) > 1
      ) {
        throw new BadRequestException(
          'El monto de la subcuenta no coincide con el total calculado.',
        );
      }
      const existingTotalCents = Math.round(existing.total * 100);
      const subAccountCents = Math.round(authoritativeSubAccountAmount * 100);
      if (subAccountCents - existingTotalCents > 1) {
        throw new BadRequestException(
          'El monto de la subcuenta supera el saldo pendiente de la mesa.',
        );
      }
      const remainingBalanceCents = existingTotalCents - subAccountCents;
      settlesSplit = remainingBalanceCents <= 1;

      childRawItems = [
        ...coreSubRawItems.map((item) => ({
          ...item,
          id: undefined,
          isSentToKitchen: false,
          sentAt: undefined,
          kitchenStatus: undefined,
        })),
      ];

      const creditItem: CartItemEntity = {
        name: `Abono subcuenta (${dto.accountName})`,
        price: -Math.abs(
          settlesSplit
            ? Math.max(
                0,
                (existing.subTotal ?? subBaseSubtotal) -
                  (existing.discountAmount ?? 0),
              )
            : subBaseSubtotal,
        ),
        size: 'único',
        quantity: 1,
        giftQuantity: 0,
        extras: [],
        isSentToKitchen: false,
      };
      remainingParentItems = [
        ...existing.items.map((item, idx) => ({
          ...item,
          id: item.id ?? -(idx + 1),
        })),
        creditItem,
      ];
    }

    // Las líneas que provienen de la orden ya tienen su catálogo y precio congelados.
    const normalizedChildItems = [
      ...childRawItems,
      ...(await this.pricing.normalizeComboItems(supplementalRawItems)),
    ];
    const hasExplicitChildPromotion =
      dto.promotionSource !== undefined ||
      dto.cuponId !== undefined ||
      dto.discountId !== undefined ||
      dto.happyHourId !== undefined ||
      Boolean(dto.promotionCode?.trim());
    const childPromotion =
      dto.mode === 'items'
        ? await this.pricing.resolvePromotion(
            dto,
            {
              cuponId: existing.cuponId,
              discountId: existing.discountId,
              happyHourId: existing.happyHourId,
            },
            existing.timestamp,
          )
        : await this.pricing.resolvePromotion(
            dto,
            undefined,
            existing.timestamp,
          );

    const explicitPromotionMatchesParent =
      (childPromotion.source === 'coupon' &&
        childPromotion.cuponId === existing.cuponId) ||
      (childPromotion.source === 'discount' &&
        childPromotion.discountId === existing.discountId) ||
      (childPromotion.source === 'happy-hour' &&
        childPromotion.happyHourId === existing.happyHourId);
    const usesParentDiscountPool =
      dto.mode === 'items' &&
      (!hasExplicitChildPromotion || explicitPromotionMatchesParent);

    const parentSplitFamily = await getSplitFamilyState(this.prisma, {
      orderId: existing.id,
      items: existing.items,
      cuponId: existing.cuponId,
    });
    const childReusesConsumedParentCoupon =
      usesParentDiscountPool &&
      parentSplitFamily.couponAlreadyConsumedBySplit &&
      childPromotion.source === 'coupon' &&
      childPromotion.cuponId === existing.cuponId;

    if (
      usesParentDiscountPool &&
      typeof dto.discountAmount === 'number' &&
      dto.discountAmount - (existing.discountAmount ?? 0) > 0.01
    ) {
      throw new BadRequestException(
        'El descuento de la subcuenta supera el descuento pendiente de la orden.',
      );
    }

    let pricedChildItems: CartItemEntity[];
    let childTotals: {
      subTotal: number;
      discountAmount: number;
      taxAmount: number;
      total: number;
    };
    if (
      childReusesConsumedParentCoupon &&
      (typeof dto.discountAmount === 'number' ||
        (existing.discountAmount ?? 0) === 0)
    ) {
      const preservedChild = await this.pricing.calculateWithPrices(
        normalizedChildItems,
        childPromotion,
        dto.discountAmount ?? 0,
        { allowConsumedCoupon: true, useSnapshotPrices: true },
      );
      pricedChildItems = preservedChild.items;
      childTotals = preservedChild.totals;
    } else {
      const unadjustedChild = await this.pricing.calculateWithPrices(
        normalizedChildItems,
        childPromotion,
        undefined,
        {
          useSnapshotPrices: true,
          ...(childReusesConsumedParentCoupon
            ? { allowConsumedCoupon: true }
            : {}),
        },
      );
      const maxParentDiscount =
        childReusesConsumedParentCoupon &&
        typeof existing.discountAmount === 'number'
          ? Math.max(0, existing.discountAmount)
          : undefined;
      const effectiveChildDiscountOverride =
        usesParentDiscountPool &&
        typeof dto.discountAmount === 'number' &&
        dto.discountAmount >= 0
          ? dto.discountAmount
          : maxParentDiscount !== undefined &&
              unadjustedChild.totals.discountAmount > maxParentDiscount + 0.01
            ? maxParentDiscount
            : undefined;
      const useChildDiscountOverride =
        usesParentDiscountPool &&
        effectiveChildDiscountOverride !== undefined &&
        ((childPromotion.source === 'none' &&
          effectiveChildDiscountOverride > 0) ||
          (childPromotion.source !== 'none' &&
            Math.abs(
              unadjustedChild.totals.discountAmount -
                effectiveChildDiscountOverride,
            ) > 0.01));
      const adjustedChild = useChildDiscountOverride
        ? await this.pricing.applyDiscountOverride(
            unadjustedChild,
            effectiveChildDiscountOverride,
          )
        : unadjustedChild;
      pricedChildItems = adjustedChild.items;
      childTotals = adjustedChild.totals;
    }

    const reconciledDtoPayments = this.reconcileSplitPayments(
      dto.payments,
      childTotals.total,
      dto.finalTotal,
    );
    const resolvedPayments = await this.resolvePayments(
      reconciledDtoPayments,
      user,
    );
    assertPaymentsMatchTotal(childTotals.total, resolvedPayments ?? []);

    const parentPromotion = await this.pricing.resolvePromotion(
      {},
      {
        cuponId: existing.cuponId,
        discountId: existing.discountId,
        happyHourId: existing.happyHourId,
      },
      existing.timestamp,
    );
    const expectedRemainingDiscount =
      dto.mode === 'items' && usesParentDiscountPool
        ? Math.max(
            0,
            Number(
              (
                (existing.discountAmount ?? 0) - childTotals.discountAmount
              ).toFixed(2),
            ),
          )
        : (existing.discountAmount ?? 0);
    const preserveParentDiscountForConsumedCoupon =
      parentSplitFamily.couponAlreadyConsumedBySplit &&
      parentPromotion.source === 'coupon';

    let pricedParentItems: CartItemEntity[];
    let parentTotals: {
      subTotal: number;
      discountAmount: number;
      taxAmount: number;
      total: number;
    };
    if (preserveParentDiscountForConsumedCoupon) {
      const preservedParent = await this.pricing.calculateWithPrices(
        remainingParentItems,
        parentPromotion,
        expectedRemainingDiscount,
        { useSnapshotPrices: true },
      );
      pricedParentItems = preservedParent.items;
      parentTotals = preservedParent.totals;
    } else {
      const unadjustedParent = await this.pricing.calculateWithPrices(
        remainingParentItems,
        parentPromotion,
        undefined,
        { useSnapshotPrices: true },
      );
      const useParentDiscountOverride =
        typeof existing.discountAmount === 'number' &&
        existing.discountAmount > 0 &&
        ((parentPromotion.source === 'none' && expectedRemainingDiscount > 0) ||
          (parentPromotion.source !== 'none' &&
            expectedRemainingDiscount + 0.01 <
              unadjustedParent.totals.discountAmount));
      const adjustedParent = useParentDiscountOverride
        ? await this.pricing.applyDiscountOverride(
            unadjustedParent,
            expectedRemainingDiscount,
          )
        : unadjustedParent;
      pricedParentItems = adjustedParent.items;
      parentTotals = adjustedParent.totals;
    }
    const rawFinalParentItems = settlesSplit
      ? this.ensureKitchenItemsSentOnSettlement(pricedParentItems, nowMs)
      : pricedParentItems;
    const finalParentItems = rawFinalParentItems.map((item) =>
      typeof item.id === 'number' && item.id < 0
        ? { ...item, id: undefined }
        : item,
    );
    pricedChildItems = pricedChildItems.map((item) => ({
      ...item,
      id: undefined,
    }));

    const pendingParentCertificateSerials =
      this.extractCertificateSerials(finalParentItems);
    const childCertificateSerials = this.extractCertificateSerials(
      pricedChildItems,
      settlesSplit
        ? [
            ...(dto.certificateSerials ?? []),
            ...pendingParentCertificateSerials,
          ]
        : (dto.certificateSerials ?? []).filter(
            (serial) =>
              !pendingParentCertificateSerials.includes(
                serial.trim().toUpperCase(),
              ),
          ),
    );
    const itemsForBenefitValidation = settlesSplit
      ? [...pricedChildItems, ...finalParentItems]
      : pricedChildItems;
    const parentCertificateSerials = settlesSplit
      ? []
      : pendingParentCertificateSerials;
    const parentCuponId =
      parentPromotion.source === 'coupon' ? parentPromotion.cuponId : null;
    const effectiveChildPromotion =
      childPromotion.source === 'none' &&
      settlesSplit &&
      !hasExplicitChildPromotion &&
      parentPromotion.source === 'coupon'
        ? parentPromotion
        : childPromotion;
    const childCuponId =
      effectiveChildPromotion.source === 'coupon'
        ? effectiveChildPromotion.cuponId
        : undefined;

    await this.assertPendingBenefitsAvailable({
      cuponId:
        childCuponId !== undefined && childCuponId !== existing.cuponId
          ? childCuponId
          : undefined,
      certificateSerials: childCertificateSerials,
      items: itemsForBenefitValidation,
      excludeOrderId: existing.id,
    });

    const customerPhone =
      dto.customerPhone?.trim() || existing.customerPhone?.trim() || undefined;
    const customerSnapshotName =
      dto.customerSnapshotName ||
      existing.customerSnapshotName ||
      (customerPhone ? `Cliente ${customerPhone}` : undefined);
    const cashierSnapshotName = user?.username ?? existing.cashierSnapshotName;
    const { customerId, cashierId, shiftId } =
      await this.referenceResolver.resolve({
        customerId: dto.customerId ?? existing.customerId,
        customerPhone,
        cashierId: user?.id,
        cashierSnapshotName,
      });

    const nextParentStatus = settlesSplit
      ? OrderStatusDto.paid
      : this.deriveGlobalStatus(finalParentItems, existing.orderType);

    let paidOrder: OrderEntity;
    let parentOrder: OrderEntity;
    let recoveredSplitAttempt = false;
    try {
      const txResult = await this.prisma.$transaction(async (tx) => {
        if (splitAttemptId && splitAttemptFingerprint) {
          await acquirePaymentAttemptLockIfSupported(tx, splitAttemptId);
          const priorInTx = await lookupAndValidatePaymentAttempt(tx, {
            attemptId: splitAttemptId,
            expectedOperation: 'SPLIT_CHECKOUT',
            targetOrderId: id,
            requestFingerprint: splitAttemptFingerprint,
          });
          if (priorInTx) {
            const [recoveredPaid, recoveredParent] = await Promise.all([
              this.repo.findById(priorInTx.resultOrderId, tx),
              this.repo.findById(priorInTx.parentOrderId ?? id, tx),
            ]);
            if (recoveredPaid && recoveredParent) {
              recoveredSplitAttempt = true;
              return {
                paidOrder: recoveredPaid,
                parentOrder: recoveredParent,
              };
            }
          }
        }
        await assertExternalPaymentReferencesNotDuplicated(tx, {
          payments: resolvedPayments,
          allowedOrderIds: [],
        });
        await this.lockUnchangedSplitParent(tx, existing);
        if (
          dto.expectedUpdatedAt &&
          existing.updatedAt?.getTime() !==
            new Date(dto.expectedUpdatedAt).getTime()
        ) {
          throw new ConflictException(
            'La orden cambió. Actualiza la mesa antes de dividir la cuenta.',
          );
        }
        await this.assertPendingBenefitsAvailable(
          {
            cuponId:
              childCuponId !== undefined && childCuponId !== existing.cuponId
                ? childCuponId
                : undefined,
            certificateSerials: childCertificateSerials,
            items: itemsForBenefitValidation,
            excludeOrderId: existing.id,
          },
          tx,
        );
        const sharesParentCoupon =
          childCuponId !== undefined && childCuponId === parentCuponId;
        const recordedSiblingCount = sharesParentCoupon
          ? await tx.order.count({
              where: {
                parentOrderId: existing.id,
                status: 'PAID',
                cuponId: childCuponId,
                couponConsumptionRecorded: true,
              },
            })
          : 0;
        const updatedParent = await this.repo.update(
          existing.id,
          {
            items: finalParentItems,
            total: parentTotals.total,
            subTotal: parentTotals.subTotal,
            discountAmount: parentTotals.discountAmount,
            taxAmount: parentTotals.taxAmount,
            cuponId: parentCuponId,
            discountId:
              parentPromotion.source === 'discount'
                ? parentPromotion.discountId
                : null,
            happyHourId:
              parentPromotion.source === 'happy-hour'
                ? parentPromotion.happyHourId
                : null,
            status: nextParentStatus,
            paidAt: settlesSplit ? new Date(nowMs) : undefined,
            allowFinalSplitSettlement: settlesSplit,
            isSentToKitchen: finalParentItems.some(
              (item) =>
                requiresKitchenPreparation(item) && item.isSentToKitchen,
            ),
            certificateSerials: parentCertificateSerials,
          },
          tx,
        );

        const createdChild = await this.repo.create(
          {
            shiftId,
            customerId: customerId ?? existing.customerId,
            items: pricedChildItems,
            subTotal: childTotals.subTotal,
            discountAmount: childTotals.discountAmount,
            taxAmount: childTotals.taxAmount,
            total: childTotals.total,
            timestamp: new Date(nowMs),
            status: OrderStatusDto.pending,
            customerSnapshotName,
            cashierId: cashierId ?? user?.id,
            cashierSnapshotName,
            waiterId: existing.waiterId,
            waiterSnapshotName: existing.waiterSnapshotName,
            orderType: dto.orderType ?? existing.orderType,
            customerAddress: dto.customerAddress ?? existing.customerAddress,
            customerPhoneSnapshot: customerPhone,
            customerRucSnapshot: dto.customerRuc || undefined,
            linkedTables: existing.linkedTables,
            isSentToKitchen: pricedChildItems.some(
              (item) =>
                requiresKitchenPreparation(item) && item.isSentToKitchen,
            ),
            cuponId: childCuponId,
            discountId:
              effectiveChildPromotion.source === 'discount'
                ? effectiveChildPromotion.discountId
                : undefined,
            happyHourId:
              effectiveChildPromotion.source === 'happy-hour'
                ? effectiveChildPromotion.happyHourId
                : undefined,
            payments: resolvedPayments,
            certificateSerials: childCertificateSerials,
            parentOrderId: existing.id,
            splitAccountName: dto.accountName.trim(),
            splitMode: dto.mode,
          },
          tx,
        );

        await this.finalization.issueInTransaction(tx, {
          orderId: createdChild.id,
          dto: {
            ...dto,
            ...(customerId ? { customerId } : {}),
            customerSnapshotName,
            customerPhone,
            payments: resolvedPayments,
            certificateSerials: childCertificateSerials,
          },
          totals: childTotals,
          promotion: effectiveChildPromotion,
          skipCouponConsumption: sharesParentCoupon && recordedSiblingCount > 0,
          cashierId: cashierId ?? user?.id,
          cashierSnapshotName,
        });

        const finalizedChild = await this.repo.findById(createdChild.id, tx);
        if (!finalizedChild) {
          throw new NotFoundException(
            'No se pudo cargar la orden de la subcuenta.',
          );
        }
        if (splitAttemptId && splitAttemptFingerprint) {
          await recordPaymentAttemptIfSupported(tx, {
            attemptId: splitAttemptId,
            operation: 'SPLIT_CHECKOUT',
            targetOrderId: existing.id,
            resultOrderId: finalizedChild.id,
            parentOrderId: existing.id,
            invoiceNumber: finalizedChild.invoice?.invoiceNumber ?? null,
            actorUserId: user?.id ?? null,
            requestFingerprint: splitAttemptFingerprint,
            payments: resolvedPayments,
          });
        }

        return {
          paidOrder: finalizedChild,
          parentOrder: updatedParent,
        };
      });
      paidOrder = txResult.paidOrder;
      parentOrder = txResult.parentOrder;
    } catch (error) {
      await this.finalization.persistTerminalCorrelativoStatusIfNeeded?.(error);
      throw error;
    }

    if (!recoveredSplitAttempt) {
      this.publishOrder(parentOrder, 'updated', {
        previousDriverId: existing.driverId,
        previousKitchenIds: collectOrderKitchenIds(existing),
      });
      this.publishOrder(paidOrder, 'created');
    }
    return { paidOrder, parentOrder };
  }

  private async prepareSplitCancellationRestore(
    child: OrderEntity,
    tx?: Prisma.TransactionClient,
  ): Promise<
    | {
        parent: OrderEntity;
        update: Parameters<IOrdersRepository['update']>[1];
      }
    | undefined
  > {
    if (!child.parentOrderId || !child.splitMode) return undefined;
    const parent = tx
      ? await this.repo.findById(child.parentOrderId, tx)
      : await this.repo.findById(child.parentOrderId);
    if (
      !parent ||
      (parent.status === OrderStatusDto.paid && Boolean(parent.invoice)) ||
      parent.status === OrderStatusDto.cancelled
    ) {
      return undefined;
    }

    let restoredItems: CartItemEntity[];
    let restoredDiscount = parent.discountAmount ?? 0;
    if (child.splitMode === 'items') {
      const productItems = child.items
        .filter(
          (item) =>
            !isPackagingOrderItem(item) &&
            !isDeliveryChargeOrderItem(item) &&
            !isSplitBillOrderItem(item),
        )
        .map((item) => ({ ...item }));
      const transferredSupplementalItems = child.items
        .filter(
          (item) =>
            isSplitSupplementalItem(item) &&
            (item.splitTransferredFromParent === true ||
              (item.splitTransferredFromParent === undefined &&
                parent.items.length === 0)),
        )
        .map((item) => ({ ...item, splitTransferredFromParent: undefined }));
      restoredItems = [
        ...parent.items,
        ...productItems,
        ...transferredSupplementalItems,
      ];
      const sharesParentPromotion =
        child.cuponId === parent.cuponId &&
        child.discountId === parent.discountId &&
        child.happyHourId === parent.happyHourId;
      if (sharesParentPromotion) {
        restoredDiscount += child.discountAmount ?? 0;
      }
    } else {
      const expectedCreditName =
        `abono subcuenta (${child.splitAccountName ?? ''})`
          .trim()
          .toLocaleLowerCase('es');
      const matchingCredits = [...parent.items]
        .map((item, index) => ({ item, index }))
        .filter(
          ({ item }) =>
            isSplitBillCreditOrderItem(item) &&
            item.name.trim().toLocaleLowerCase('es') === expectedCreditName,
        );
      const expectedCreditAmount = Math.abs(child.subTotal ?? child.total);
      const creditIndex =
        [...matchingCredits]
          .reverse()
          .find(
            ({ item }) =>
              Math.abs(Math.abs(item.price) - expectedCreditAmount) <= 0.02,
          )?.index ?? matchingCredits.at(-1)?.index;
      if (creditIndex === undefined) {
        throw new ConflictException(
          'No se encontró el abono correspondiente en la orden principal.',
        );
      }
      restoredItems = parent.items.filter((_, index) => index !== creditIndex);
    }

    const promotion = await this.pricing.resolvePromotion(
      {},
      {
        cuponId: parent.cuponId,
        discountId: parent.discountId,
        happyHourId: parent.happyHourId,
      },
      parent.timestamp,
    );
    const { items, totals } = await this.pricing.calculateWithPrices(
      restoredItems,
      promotion,
      restoredDiscount,
      { useSnapshotPrices: true },
    );
    const parentItemIds = new Set(parent.items.map((item) => item.id));
    return {
      parent,
      update: {
        items: items.map((item) =>
          parentItemIds.has(item.id) ? item : { ...item, id: undefined },
        ),
        total: totals.total,
        subTotal: totals.subTotal,
        discountAmount: totals.discountAmount,
        taxAmount: totals.taxAmount,
        status: this.deriveGlobalStatus(items, parent.orderType),
        paidAt: null,
        certificateSerials: this.extractCertificateSerials(items),
      },
    };
  }

  private ensureKitchenItemsSentOnSettlement(
    items: readonly CartItemEntity[],
    nowMs: number,
  ): CartItemEntity[] {
    return items.map((item) => {
      if (!requiresKitchenPreparation(item)) {
        return {
          ...item,
          isSentToKitchen: false,
          sentAt: undefined,
          kitchenStatus: undefined,
        };
      }
      if (item.isSentToKitchen) {
        return item;
      }
      return {
        ...item,
        isSentToKitchen: true,
        sentAt: item.sentAt ?? nowMs,
        kitchenStatus: item.kitchenStatus ?? KitchenStatusDto.pending,
      };
    });
  }

  private async lockUnchangedSplitParent(
    tx: Prisma.TransactionClient,
    existing: OrderEntity,
    allowSettledAggregate = false,
  ): Promise<void> {
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        status: string;
        updatedAt: Date;
        invoiceNumber: string | null;
      }>
    >`
      SELECT id, status, "updatedAt", "invoiceNumber"
      FROM "Order"
      WHERE id = ${existing.id}
      FOR UPDATE
    `;
    const locked = rows[0];
    if (!locked) throw new NotFoundException('Orden no encontrada');
    const isAllowedPaidAggregate =
      allowSettledAggregate &&
      locked.status === 'PAID' &&
      !locked.invoiceNumber;
    if (
      locked.status === 'CANCELLED' ||
      (locked.status === 'PAID' && !isAllowedPaidAggregate)
    ) {
      throw new ConflictException('La orden ya fue cobrada o anulada.');
    }
    if (
      !existing.updatedAt ||
      locked.updatedAt.getTime() !== existing.updatedAt.getTime()
    ) {
      throw new ConflictException(
        'La orden cambió mientras se procesaba la subcuenta. Actualiza la mesa e inténtalo nuevamente.',
      );
    }
  }

  private subtractSubAccountItems(
    parentItems: readonly CartItemEntity[],
    subItems: readonly CartItemEntity[],
    nowMs: number,
  ): {
    remainingParentItems: CartItemEntity[];
    matchedCoreItems: CartItemEntity[];
  } {
    const pool: CartItemEntity[] = parentItems.map((item, idx) => ({
      ...item,
      id: item.id ?? -(idx + 1),
      extras: [...(item.extras ?? [])],
    }));
    const matchedCoreItems: CartItemEntity[] = [];

    for (const subItem of subItems) {
      if (isSplitSupplementalItem(subItem)) {
        const original = pool.find(
          (candidate) =>
            candidate.id === subItem.id &&
            isSplitSupplementalItem(candidate) &&
            isPackagingOrderItem(candidate) === isPackagingOrderItem(subItem),
        );
        if (
          !original ||
          subItem.quantity > original.quantity ||
          subItem.giftQuantity > 0
        ) {
          throw new BadRequestException(
            `El cargo seleccionado de ${subItem.name} no coincide con la orden principal.`,
          );
        }
        original.quantity -= subItem.quantity;
        matchedCoreItems.push({
          ...original,
          quantity: subItem.quantity,
          splitTransferredFromParent: true,
        });
        continue;
      }

      let qtyNeeded = subItem.quantity;
      let giftNeeded = Math.max(0, subItem.giftQuantity ?? 0);

      const candidates = pool.filter((candidate) => {
        if (
          candidate.quantity <= 0 ||
          isSplitBillOrderItem(candidate) ||
          isPackagingOrderItem(candidate) ||
          isDeliveryChargeOrderItem(candidate)
        ) {
          return false;
        }
        if (subItem.id !== undefined && candidate.id === subItem.id) {
          return true;
        }
        return (
          candidate.name.toLowerCase() === subItem.name.toLowerCase() &&
          candidate.size.toLowerCase() === subItem.size.toLowerCase() &&
          Math.abs(candidate.price - subItem.price) < 0.01 &&
          JSON.stringify(candidate.extras ?? []) ===
            JSON.stringify(subItem.extras ?? [])
        );
      });

      candidates.sort((a, b) => {
        const aExact = subItem.id !== undefined && a.id === subItem.id ? 0 : 1;
        const bExact = subItem.id !== undefined && b.id === subItem.id ? 0 : 1;
        return aExact - bExact;
      });

      for (const candidate of candidates) {
        if (qtyNeeded <= 0) break;
        const takeQty = Math.min(qtyNeeded, candidate.quantity);
        const takeGift = Math.min(
          giftNeeded,
          candidate.giftQuantity ?? 0,
          takeQty,
        );

        candidate.quantity -= takeQty;
        candidate.giftQuantity = Math.max(
          0,
          (candidate.giftQuantity ?? 0) - takeGift,
        );
        if (candidate.giftReason === 'happy-hour-2x1') {
          candidate.giftQuantity = Math.min(
            candidate.giftQuantity,
            Math.floor(candidate.quantity / 2),
          );
          if (candidate.giftQuantity === 0) {
            candidate.giftReason = undefined;
            if (candidate.note === '2x1 Happy Hour') {
              candidate.note = undefined;
            }
          }
        }

        const isKitchen = requiresKitchenPreparation(candidate);
        const resolvedChildGiftReason =
          candidate.giftReason === 'happy-hour-2x1' ||
          subItem.giftReason === 'happy-hour-2x1'
            ? takeGift > 0 && Math.floor(takeQty / 2) >= takeGift
              ? 'happy-hour-2x1'
              : undefined
            : (subItem.giftReason ?? candidate.giftReason);
        const resolvedChildGiftQty =
          resolvedChildGiftReason === 'happy-hour-2x1'
            ? Math.min(takeGift, Math.floor(takeQty / 2))
            : takeGift;

        matchedCoreItems.push({
          ...candidate,
          quantity: takeQty,
          giftQuantity: resolvedChildGiftQty,
          giftReason: resolvedChildGiftReason,
          note:
            resolvedChildGiftQty === 0 &&
            (subItem.note ?? candidate.note) === '2x1 Happy Hour'
              ? undefined
              : (subItem.note ?? candidate.note),
          isSentToKitchen: isKitchen ? true : false,
          sentAt: isKitchen ? (candidate.sentAt ?? nowMs) : undefined,
          kitchenStatus: isKitchen
            ? (candidate.kitchenStatus ?? KitchenStatusDto.pending)
            : undefined,
        });

        qtyNeeded -= takeQty;
        giftNeeded -= takeGift;
      }

      if (qtyNeeded > 0 || giftNeeded > 0) {
        throw new BadRequestException(
          `La cantidad o regalía seleccionada de ${subItem.name} supera la disponible en la orden.`,
        );
      }
    }

    return {
      remainingParentItems: pool.filter((item) => item.quantity > 0),
      matchedCoreItems,
    };
  }

  private reconcileSplitPayments(
    payments: OrderPaymentDto[],
    targetTotal: number,
    clientTotal?: number,
  ): OrderPaymentDto[] {
    return reconcileSplitOrderPayments(payments, targetTotal, clientTotal);
  }

  private assertSplitBillCreditsUnchanged(
    existingItems: readonly CartItemEntity[],
    incomingItems: readonly CartItemEntity[],
  ): void {
    const existingCredits = existingItems.filter(isSplitBillOrderItem);
    const incomingCredits = incomingItems.filter(isSplitBillOrderItem);
    if (existingCredits.length !== incomingCredits.length) {
      throw new BadRequestException(
        'Los abonos de subcuenta no se pueden agregar ni eliminar al editar una orden.',
      );
    }

    const incomingById = new Map(
      incomingCredits.flatMap((item) =>
        item.id === undefined ? [] : [[item.id, item] as const],
      ),
    );
    for (const credit of existingCredits) {
      const incoming =
        credit.id === undefined ? undefined : incomingById.get(credit.id);
      const unchanged =
        incoming !== undefined &&
        incoming.productId === undefined &&
        incoming.name === credit.name &&
        incoming.price === credit.price &&
        incoming.size === credit.size &&
        incoming.quantity === 1 &&
        credit.quantity === 1 &&
        (incoming.giftQuantity ?? 0) === 0 &&
        incoming.extras.length === 0;
      if (!unchanged) {
        throw new BadRequestException(
          'Los abonos de subcuenta no se pueden modificar al editar una orden.',
        );
      }
    }
  }

  private mergePaidOrderOperationalItems(
    existingItems: readonly CartItemEntity[],
    incomingItems: readonly CartItemEntity[],
  ): CartItemEntity[] {
    if (incomingItems.length !== existingItems.length) {
      throw new BadRequestException(
        'No se puede modificar el contenido comercial de una orden facturada.',
      );
    }

    const incomingById = new Map<number, CartItemEntity>();
    for (const item of incomingItems) {
      if (item.id !== undefined) {
        incomingById.set(item.id, item);
      }
    }

    const usedIncomingIndexes = new Set<number>();

    return existingItems.map((prev, idx) => {
      let incoming: CartItemEntity | undefined;
      if (prev.id !== undefined && incomingById.has(prev.id)) {
        incoming = incomingById.get(prev.id);
        const foundIdx = incomingItems.indexOf(incoming!);
        if (foundIdx >= 0) usedIncomingIndexes.add(foundIdx);
      } else if (
        !usedIncomingIndexes.has(idx) &&
        incomingItems[idx]?.id === undefined
      ) {
        incoming = incomingItems[idx];
        usedIncomingIndexes.add(idx);
      }

      if (!incoming || !this.isCommerciallySameOrderItem(prev, incoming)) {
        throw new BadRequestException(
          'No se puede modificar el contenido comercial de una orden facturada.',
        );
      }

      if (!requiresKitchenPreparation(prev)) {
        return prev;
      }

      const mergedComboSelections =
        prev.comboSelections && incoming.comboSelections
          ? prev.comboSelections.map((prevSel, selIdx) => {
              if (prevSel.requiresPreparation === false) return prevSel;
              const incSel = incoming.comboSelections?.[selIdx];
              return incSel
                ? {
                    ...prevSel,
                    kitchenStatus:
                      incSel.kitchenStatus ?? prevSel.kitchenStatus,
                  }
                : prevSel;
            })
          : prev.comboSelections;

      return {
        ...prev,
        isSentToKitchen: Boolean(
          prev.isSentToKitchen || incoming.isSentToKitchen,
        ),
        sentAt: incoming.sentAt ?? prev.sentAt,
        kitchenStatus: incoming.kitchenStatus ?? prev.kitchenStatus,
        comboSelections: mergedComboSelections,
      };
    });
  }

  private isCommerciallySameOrderItem(
    prev: CartItemEntity,
    incoming: CartItemEntity,
  ): boolean {
    if ((incoming.productId ?? null) !== (prev.productId ?? null)) return false;
    if (incoming.name.trim() !== prev.name.trim()) return false;
    if (incoming.size.trim().toLowerCase() !== prev.size.trim().toLowerCase()) {
      return false;
    }
    if (incoming.quantity !== prev.quantity) return false;
    if ((incoming.giftQuantity ?? 0) !== (prev.giftQuantity ?? 0)) return false;
    if ((incoming.giftReason ?? null) !== (prev.giftReason ?? null)) {
      return false;
    }
    if ((incoming.note ?? null) !== (prev.note ?? null)) return false;
    if (Boolean(incoming.isCombo) !== Boolean(prev.isCombo)) return false;

    const prevExtras = [...(prev.extras ?? [])].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    const incExtras = [...(incoming.extras ?? [])].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    if (prevExtras.length !== incExtras.length) return false;
    for (let i = 0; i < prevExtras.length; i++) {
      if (
        prevExtras[i].name.trim().toLowerCase() !==
          incExtras[i].name.trim().toLowerCase() ||
        Math.abs(prevExtras[i].price - incExtras[i].price) > 0.01
      ) {
        return false;
      }
    }

    const prevSelections = prev.comboSelections ?? [];
    const incSelections = incoming.comboSelections ?? [];
    if (prevSelections.length !== incSelections.length) return false;
    for (let i = 0; i < prevSelections.length; i++) {
      const pSel = prevSelections[i];
      const iSel = incSelections[i];
      if (
        pSel.groupId !== iSel.groupId ||
        pSel.productId !== iSel.productId ||
        (pSel.size ?? null) !== (iSel.size ?? null) ||
        pSel.quantity !== iSel.quantity
      ) {
        return false;
      }
    }

    return true;
  }

  private extractCertificateSerials(
    items: readonly CartItemEntity[],
    explicitSerials?: readonly string[],
  ): string[] {
    const fromItems = items.flatMap((item) => {
      const giftQuantity = item.giftQuantity ?? 0;
      const serial = extractCertificateSerialFromNote(item.note);
      const hasVale = hasValeNotePrefix(item.note);

      if (giftQuantity > 0 && item.giftReason !== 'happy-hour-2x1') {
        if (!serial) {
          throw new BadRequestException(
            `Las unidades regaladas de ${item.name} requieren una promoción o certificado válido`,
          );
        }
        return [serial];
      }

      if (hasVale) {
        if (!serial) {
          throw new BadRequestException(
            `Las unidades regaladas de ${item.name} requieren una promoción o certificado válido`,
          );
        }
        return giftQuantity > 0 ? [serial] : [];
      }

      return [];
    });
    const raw =
      explicitSerials !== undefined
        ? [...explicitSerials, ...fromItems]
        : fromItems;
    return Array.from(
      new Set(
        raw
          .map((serial) => serial.trim().toUpperCase())
          .filter((serial) => serial.length > 0),
      ),
    ).sort();
  }

  private async runInTransactionIfAvailable<T>(
    fn: (tx?: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    if (typeof this.prisma?.$transaction === 'function') {
      return this.prisma.$transaction((tx) => fn(tx));
    }
    return fn(undefined);
  }

  private async assertPendingBenefitsAvailable(
    params: {
      cuponId?: number;
      certificateSerials: readonly string[];
      excludeOrderId?: string;
      items?: readonly CartItemEntity[];
    },
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma;
    const certificateGiftedItems = (params.items ?? []).filter(
      (item) =>
        (item.giftQuantity ?? 0) > 0 && item.giftReason !== 'happy-hour-2x1',
    );
    for (const item of certificateGiftedItems) {
      const serial = extractCertificateSerialFromNote(item.note);
      if (!serial || !params.certificateSerials.includes(serial)) {
        throw new BadRequestException(
          `Las unidades regaladas de ${item.name} requieren una promoción o certificado válido`,
        );
      }
    }

    if (params.certificateSerials.length > 0) {
      if (typeof tx?.$queryRaw === 'function') {
        for (const serial of [...params.certificateSerials].sort()) {
          await tx.$queryRaw`
            SELECT id
            FROM "Certificado"
            WHERE UPPER(serial) = ${serial} AND "deletedAt" IS NULL
            FOR UPDATE
          `;
        }
      }

      const certificates = await db.certificado.findMany({
        where: {
          serial: { in: [...params.certificateSerials] },
          deletedAt: null,
        },
        select: {
          serial: true,
          status: true,
          amount: true,
          items: { select: { productId: true, quantity: true } },
        },
      });
      const bySerial = new Map(
        certificates.map((cert) => [cert.serial.toUpperCase(), cert]),
      );
      for (const serial of params.certificateSerials) {
        const cert = bySerial.get(serial);
        if (!cert) {
          throw new BadRequestException(`Certificado no encontrado: ${serial}`);
        }
        if (cert.status !== CertificadoStatus.DISPONIBLE) {
          throw new BadRequestException(
            `El certificado ${serial} no está disponible`,
          );
        }

        if (params.items !== undefined) {
          const taggedItems = certificateGiftedItems.filter(
            (item) => extractCertificateSerialFromNote(item.note) === serial,
          );
          if (taggedItems.length === 0) {
            throw new BadRequestException(
              `El certificado ${serial} no está asociado a productos regalados`,
            );
          }

          if (Array.isArray(cert.items) && cert.items.length > 0) {
            const authorized = new Map(
              cert.items.map((item) => [item.productId, item.quantity]),
            );
            const redeemed = new Map<string, number>();
            for (const item of taggedItems) {
              if (!item.productId || !authorized.has(item.productId)) {
                throw new BadRequestException(
                  `El certificado ${serial} no autoriza el producto ${item.name}`,
                );
              }
              redeemed.set(
                item.productId,
                (redeemed.get(item.productId) ?? 0) + (item.giftQuantity ?? 0),
              );
            }
            for (const [productId, quantity] of authorized) {
              if ((redeemed.get(productId) ?? 0) !== quantity) {
                throw new BadRequestException(
                  `Las cantidades canjeadas no coinciden con el certificado ${serial}`,
                );
              }
            }
          }

          if (cert.amount !== undefined && cert.amount !== null) {
            const maxAmount =
              typeof cert.amount === 'number'
                ? cert.amount
                : cert.amount.toNumber();
            const redeemedAmount = taggedItems.reduce(
              (sum, item) => sum + item.price * (item.giftQuantity ?? 0),
              0,
            );
            if (redeemedAmount - maxAmount > 0.01) {
              throw new BadRequestException(
                `El valor canjeado supera el monto del certificado ${serial}`,
              );
            }
          }
        }
      }

      const activeOrdersWithCerts = await db.order.findMany({
        where: {
          status: { notIn: ['PAID', 'CANCELLED'] },
          NOT: { pendingCertificateSerials: { equals: Prisma.DbNull } },
          ...(params.excludeOrderId
            ? { id: { not: params.excludeOrderId } }
            : {}),
        },
        select: { pendingCertificateSerials: true },
      });

      const reservedSerials = new Set(
        activeOrdersWithCerts.flatMap((order) =>
          Array.isArray(order.pendingCertificateSerials)
            ? order.pendingCertificateSerials
                .filter((s): s is string => typeof s === 'string')
                .map((s) => s.trim().toUpperCase())
            : [],
        ),
      );

      for (const serial of params.certificateSerials) {
        if (reservedSerials.has(serial)) {
          throw new BadRequestException(
            `El certificado ${serial} ya está reservado en otra orden en curso.`,
          );
        }
      }
    }

    if (params.cuponId !== undefined) {
      if (typeof tx?.$queryRaw === 'function') {
        await tx.$queryRaw`
          SELECT id
          FROM "Cupon"
          WHERE id = ${params.cuponId} AND "deletedAt" IS NULL
          FOR UPDATE
        `;
      }
      const coupon = await db.cupon.findUnique({
        where: { id: params.cuponId },
        select: { maxUses: true, currentUses: true, deletedAt: true },
      });
      if (!coupon || coupon.deletedAt) {
        throw new BadRequestException('Cupón no encontrado');
      }
      if (coupon.maxUses > 0) {
        const reservedCouponCount = await db.order.count({
          where: {
            cuponId: params.cuponId,
            status: { notIn: ['PAID', 'CANCELLED'] },
            ...(params.excludeOrderId
              ? { id: { not: params.excludeOrderId } }
              : {}),
          },
        });
        if (coupon.currentUses + reservedCouponCount >= coupon.maxUses) {
          throw new BadRequestException(
            'El cupón agotó su cantidad de usos (incluyendo órdenes en curso).',
          );
        }
      }
    }
  }

  private async resolveCancellationPolicy(
    order: OrderEntity,
    dto: UpdateOrderStatusDto,
  ) {
    const saved = await this.prisma.appConfig.findUnique({
      where: { id: VOID_WASTE_POLICY_CONFIG_ID },
      select: { data: true },
    });
    const config = normalizeVoidWastePolicyConfig(
      saved?.data ?? DEFAULT_VOID_WASTE_POLICY_CONFIG,
    );
    const isEmptyPendingOrder =
      order.items.length === 0 && order.status === OrderStatusDto.pending;
    const reason =
      config.reasons.find(
        (candidate) =>
          candidate.id === dto.cancelReasonId && candidate.isActive,
      ) ??
      (isEmptyPendingOrder
        ? (config.reasons.find(
            (candidate) => candidate.isActive && !candidate.requiresSupervisor,
          ) ?? config.reasons.find((candidate) => candidate.isActive))
        : undefined);
    if (!reason) {
      throw new BadRequestException(
        'Selecciona un motivo de anulación activo y válido.',
      );
    }

    const wasPrepared = order.items.some(
      (item) =>
        requiresKitchenPreparation(item) &&
        item.isSentToKitchen &&
        (item.kitchenStatus === KitchenStatusDto.preparing ||
          item.kitchenStatus === KitchenStatusDto.ready ||
          item.kitchenStatus === KitchenStatusDto.delivered),
    );
    const requiresSupervisor =
      reason.requiresSupervisor ||
      (config.requireSupervisorForPaidOrders &&
        order.status === OrderStatusDto.paid) ||
      (config.requireSupervisorWhenPreparationStarted && wasPrepared);

    return { config, reason, wasPrepared, requiresSupervisor };
  }

  private async resolvePayments(
    payments?: OrderPaymentDto[],
    user?: AuthenticatedUser,
  ): Promise<
    | Array<
        OrderPaymentDto & { cashierId?: string; cashierSnapshotName?: string }
      >
    | undefined
  > {
    if (!payments) return undefined;
    const [saved, general] = await Promise.all([
      this.prisma.appConfig.findUnique({
        where: { id: PAYMENT_METHODS_CONFIG_ID },
        select: { data: true },
      }),
      this.prisma.appConfig.findUnique({
        where: { id: 'general_config' },
        select: { data: true },
      }),
    ]);
    const configuredMethods = normalizePaymentMethodsConfig(
      saved?.data ?? DEFAULT_PAYMENT_METHODS_CONFIG,
    );
    const generalData =
      typeof general?.data === 'object' &&
      general.data !== null &&
      !Array.isArray(general.data)
        ? (general.data as Record<string, unknown>)
        : undefined;
    const defaultExchangeRate = Number(generalData?.exchangeRate);
    const config = resolveOperationalPaymentMethods(
      configuredMethods,
      generalData,
    );
    if (
      payments.length > 0 &&
      !config.methods.some((method) => method.isActive)
    ) {
      throw new BadRequestException(
        'Configura al menos un método de pago activo antes de cobrar.',
      );
    }

    const normalized = normalizeAndValidateOrderPayments(
      payments,
      config.methods,
      defaultExchangeRate,
    );
    const cashierActor =
      user?.role === UserRoleDto.motorizado ? undefined : user;
    return normalized.map((payment) => ({
      ...payment,
      cashierId: cashierActor?.id,
      cashierSnapshotName: cashierActor?.username,
    }));
  }

  private publishOrder(
    order: OrderEntity,
    mutation: OrderSynchronizationMutation,
    previous?: {
      previousDriverId?: string | null;
      previousKitchenIds?: readonly string[];
    },
  ): void {
    this.eventEmitter.emit(ORDER_SYNCHRONIZED_EVENT, {
      mutation,
      order,
      ...(previous?.previousDriverId !== undefined
        ? { previousDriverId: previous.previousDriverId }
        : {}),
      ...(previous?.previousKitchenIds?.length
        ? { previousKitchenIds: previous.previousKitchenIds }
        : {}),
    });
  }

  private assertDeliveryPrepared(items: CartItemEntity[]): void {
    const hasPendingPreparation = items.some(
      (item) =>
        requiresKitchenPreparation(item) &&
        (!item.isSentToKitchen ||
          (item.kitchenStatus !== KitchenStatusDto.ready &&
            item.kitchenStatus !== KitchenStatusDto.delivered)),
    );
    if (hasPendingPreparation) {
      throw new BadRequestException(
        'El pedido aún no está listo en cocina para ser entregado.',
      );
    }
  }

  private isReadyForPickup(items: CartItemEntity[]): boolean {
    const sentItems = items.filter(
      (item) => requiresKitchenPreparation(item) && item.isSentToKitchen,
    );
    if (sentItems.length === 0) return false;
    return sentItems.every(
      (i) =>
        i.kitchenStatus === KitchenStatusDto.ready ||
        i.kitchenStatus === KitchenStatusDto.delivered,
    );
  }

  private emitOrderReady(order: OrderEntity): void {
    this.eventEmitter.emit('order.ready', {
      orderId: order.id,
      isFullOrder: true,
      tableName: order.linkedTables?.[0],
      customerName: order.customerSnapshotName,
    });
  }

  private deriveGlobalStatus(
    items: CartItemEntity[],
    orderType?: OrderTypeDto,
  ): OrderStatusDto {
    const sentItems = items.filter(
      (item) => requiresKitchenPreparation(item) && item.isSentToKitchen,
    );

    if (sentItems.length === 0) {
      return OrderStatusDto.pending;
    }

    const anyPending = sentItems.some(
      (i) => i.kitchenStatus === KitchenStatusDto.pending,
    );
    if (anyPending) return OrderStatusDto.pending;

    const anyPreparing = sentItems.some(
      (i) => i.kitchenStatus === KitchenStatusDto.preparing,
    );
    if (anyPreparing) return OrderStatusDto.preparing;

    const allDelivered = sentItems.every(
      (i) => i.kitchenStatus === KitchenStatusDto.delivered,
    );
    if (allDelivered) {
      if (orderType === OrderTypeDto.delivery) {
        return OrderStatusDto.ready;
      }
      return OrderStatusDto.delivered;
    }

    const anyReady = sentItems.some(
      (i) => i.kitchenStatus === KitchenStatusDto.ready,
    );
    if (anyReady) return OrderStatusDto.ready;

    return OrderStatusDto.pending;
  }

  private asKitchenStatusOrUndefined(
    status: OrderStatusDto,
  ): KitchenStatusDto | undefined {
    switch (status) {
      case OrderStatusDto.pending:
        return KitchenStatusDto.pending;
      case OrderStatusDto.preparing:
        return KitchenStatusDto.preparing;
      case OrderStatusDto.ready:
        return KitchenStatusDto.ready;
      case OrderStatusDto.delivered:
        return KitchenStatusDto.delivered;
      default:
        return undefined;
    }
  }
}
