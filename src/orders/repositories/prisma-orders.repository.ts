import { Injectable, Optional } from '@nestjs/common';
import {
  PaymentMethod,
  Prisma,
  type KitchenStatus,
  type OrderStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { IOrdersRepository } from '../interfaces/orders.repository';
import type { OrderEntity } from '../entities/order.entity';
import type {
  CartItemEntity,
  SelectedComboOptionEntity,
} from '../entities/order-item.entity';
import { KitchenStatusDto } from '../dto/kitchen-status.dto';
import { OrderStatusDto } from '../dto/order-status.dto';
import {
  fromDbKitchenStatus,
  fromDbOrderStatus,
  fromDbOrderType,
  fromDbPaymentMethod,
  toDbKitchenStatus,
  toDbOrderStatus,
  toDbOrderType,
  toDbPaymentMethod,
} from '../mappers/status.mapper';
import type { OrderHistoryPage } from '../interfaces/orders.repository';
import { getBusinessDayBounds } from '../../common/time/business-time.util';
import {
  assertOrderTableDestinations,
  lockOrderTables,
  occupyOrderTables,
} from './order-table-occupancy';
import { SyncOutboxWriterService } from '../../sync/services/sync-outbox-writer.service';

const MAX_TODAY_OR_ACTIVE_ORDERS = 500;

@Injectable()
export class PrismaOrdersRepository implements IOrdersRepository {
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    private readonly syncOutbox?: SyncOutboxWriterService,
  ) {}

  private paidInRange(startDate: Date, endDate: Date): Prisma.OrderWhereInput {
    const dateRange = { gte: startDate, lte: endDate };
    return {
      status: 'PAID',
      OR: [{ paidAt: dateRange }, { paidAt: null, timestamp: dateRange }],
    };
  }

  async listTodayOrActive(
    now: Date,
    filters?: {
      driverId?: string;
      kitchenId?: string;
      limit?: number;
      deliveryOnly?: boolean;
    },
  ): Promise<OrderEntity[]> {
    const { startOfDay, endOfDay } = getBusinessDayBounds(now);
    const take = Math.min(
      Math.max(1, filters?.limit ?? MAX_TODAY_OR_ACTIVE_ORDERS),
      MAX_TODAY_OR_ACTIVE_ORDERS,
    );

    const deliveryOnly = Boolean(filters?.deliveryOnly || filters?.driverId);
    const conditions: Prisma.OrderWhereInput[] = deliveryOnly ? [{
      orderType: 'DELIVERY',
      driverId: filters?.driverId,
      OR: [
        { status: { notIn: ['PAID', 'CANCELLED'] } },
        this.paidInRange(startOfDay, endOfDay),
      ],
    }] : [
      {
        OR: [
          { timestamp: { gte: startOfDay } },
          { paidAt: { gte: startOfDay } },
          { status: { notIn: ['PAID', 'CANCELLED'] satisfies OrderStatus[] } },
          {
            status: 'PAID',
            isSentToKitchen: true,
            items: {
              some: {
                isSentToKitchen: true,
                requiresPreparation: true,
                OR: [
                  { kitchenStatus: null },
                  { kitchenStatus: { not: 'DELIVERED' } },
                ],
              },
            },
          },
        ],
      },
    ];

    if (filters?.kitchenId) {
      conditions.push({
        items: {
          some: {
            OR: [
              { isCombo: false, kitchenId: filters.kitchenId },
              {
                isCombo: true,
                comboSelections: {
                  array_contains: [{ kitchenId: filters.kitchenId }],
                },
              },
            ],
          },
        },
      });
    }

    const orders = await this.prisma.order.findMany({
      where: conditions.length === 1 ? conditions[0] : { AND: conditions },
      take,
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        payments: true,
        items: {
          include: { extras: true, product: { select: { categoryId: true } } },
          orderBy: { id: 'asc' },
        },
        linkedTables: { select: { tableId: true } },
      },
      orderBy: deliveryOnly
        ? [{ status: 'asc' }, { timestamp: 'desc' }, { id: 'desc' }]
        : [{ timestamp: 'desc' }, { id: 'desc' }],
    });

    return orders.map((o) => this.mapOrder(o));
  }

  async listHistory(params: {
    startDate: Date;
    endDate: Date;
    page: number;
    pageSize: number;
    search?: string;
    paymentMethodId?: string;
    view?: 'all' | 'invoices';
    statuses?: import('../dto/order-status.dto').OrderStatusDto[];
    driverId?: string;
    kitchenId?: string;
  }): Promise<OrderHistoryPage> {
    const dateRange = { gte: params.startDate, lte: params.endDate };
    const baseConditions: Prisma.OrderWhereInput[] = [
      {
        OR: [{ paidAt: dateRange }, { paidAt: null, timestamp: dateRange }],
      },
      {
        NOT: {
          status: 'PAID',
          invoiceNumber: null,
          splitOrders: { some: {} },
        },
      },
    ];
    if (params.driverId) {
      baseConditions.push({
        orderType: 'DELIVERY',
        driverId: params.driverId,
      });
    }
    if (params.kitchenId) {
      baseConditions.push({
        items: {
          some: {
            OR: [
              { isCombo: false, kitchenId: params.kitchenId },
              {
                isCombo: true,
                comboSelections: {
                  array_contains: [{ kitchenId: params.kitchenId }],
                },
              },
            ],
          },
        },
      });
    }
    if (params.statuses?.length) {
      baseConditions.push({
        status: { in: params.statuses.map(toDbOrderStatus) },
      });
    }
    if (params.view === 'invoices') {
      baseConditions.push({
        OR: [
          { status: 'PAID' },
          { status: 'CANCELLED' },
          { status: 'DELIVERED', linkedTables: { none: {} } },
        ],
      });
    }
    if (params.search) {
      const tableSearch = params.search.replace(/^mesa\s+/i, '');
      baseConditions.push({
        OR: [
          { id: { contains: params.search, mode: 'insensitive' } },
          {
            invoiceNumber: {
              contains: params.search,
              mode: 'insensitive',
            },
          },
          {
            customerSnapshotName: {
              contains: params.search,
              mode: 'insensitive',
            },
          },
          {
            customer: {
              name: { contains: params.search, mode: 'insensitive' },
            },
          },
          {
            cashierSnapshotName: {
              contains: params.search,
              mode: 'insensitive',
            },
          },
          {
            linkedTables: {
              some: {
                tableId: { contains: tableSearch, mode: 'insensitive' },
              },
            },
          },
        ],
      });
    }
    const baseWhere: Prisma.OrderWhereInput = {
      AND: baseConditions,
    };

    let paymentWhere: Prisma.OrderWhereInput = {};
    if (params.paymentMethodId === 'MIXTO') {
      const mixedOrders = await this.prisma.$queryRaw<
        Array<{ orderId: string }>
      >(
        Prisma.sql`
          SELECT p."orderId"
          FROM "Payment" p
          INNER JOIN "Order" o ON o."id" = p."orderId"
          WHERE COALESCE(o."paidAt", o."timestamp") >= ${params.startDate}
            AND COALESCE(o."paidAt", o."timestamp") <= ${params.endDate}
          GROUP BY p."orderId"
          HAVING COUNT(*) > 1
        `,
      );
      paymentWhere = { id: { in: mixedOrders.map((row) => row.orderId) } };
    } else if (params.paymentMethodId?.startsWith('legacy:')) {
      const method = params.paymentMethodId.slice('legacy:'.length);
      if (Object.values(PaymentMethod).includes(method as PaymentMethod)) {
        paymentWhere = {
          OR: [
            { payments: { some: { method: method as PaymentMethod } } },
            ...(method === PaymentMethod.EFECTIVO
              ? [{ payments: { none: {} } }]
              : []),
          ],
        };
      } else {
        paymentWhere = { id: { in: [] } };
      }
    } else if (params.paymentMethodId) {
      paymentWhere = {
        payments: { some: { methodConfigId: params.paymentMethodId } },
      };
    }

    const where: Prisma.OrderWhereInput = {
      AND: [baseWhere, paymentWhere],
    };
    const [rows, total, paymentMethods, ordersWithoutPayments] =
      await Promise.all([
        this.prisma.order.findMany({
          where,
          skip: (params.page - 1) * params.pageSize,
          take: params.pageSize,
          include: {
            customer: { select: { id: true, name: true, phone: true } },
            payments: true,
            items: {
              include: {
                extras: true,
                product: { select: { categoryId: true } },
              },
              orderBy: { id: 'asc' },
            },
            linkedTables: { select: { tableId: true } },
          },
          orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
        }),
        this.prisma.order.count({ where }),
        this.prisma.payment.findMany({
          where: { order: baseWhere },
          select: {
            method: true,
            methodConfigId: true,
            methodSnapshotName: true,
          },
          distinct: ['methodConfigId', 'method'],
        }),
        this.prisma.order.count({
          where: { AND: [baseWhere, { payments: { none: {} } }] },
        }),
      ]);

    const paymentMethodOptions = new Map<string, string>();
    for (const payment of paymentMethods) {
      const id = payment.methodConfigId ?? `legacy:${payment.method}`;
      const fallbackName =
        payment.method === PaymentMethod.EFECTIVO
          ? 'Efectivo'
          : payment.method === PaymentMethod.TARJETA
            ? 'POS Tarjeta'
            : 'App / Transferencia';
      paymentMethodOptions.set(
        id,
        payment.methodSnapshotName?.trim() || fallbackName,
      );
    }
    if (ordersWithoutPayments > 0) {
      paymentMethodOptions.set('legacy:EFECTIVO', 'Efectivo');
    }
    paymentMethodOptions.set('MIXTO', 'Mixto');

    return {
      items: rows.map((row) => this.mapOrder(row)),
      total,
      paymentMethodOptions: [...paymentMethodOptions.entries()]
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  async listByDriverAndDate(
    driverId: string,
    startDate: Date,
    endDate: Date,
  ): Promise<OrderEntity[]> {
    const includeActive = endDate.getTime() >= Date.now() - 60_000;
    const list = await this.prisma.order.findMany({
      where: {
        driverId,
        orderType: 'DELIVERY',
        status: { not: 'CANCELLED' },
        OR: [
          this.paidInRange(startDate, endDate),
          {
            status: { not: 'PAID' },
            timestamp: { gte: startDate, lte: endDate },
          },
          ...(includeActive
            ? [
                {
                  status: {
                    notIn: ['PAID', 'CANCELLED'] satisfies OrderStatus[],
                  },
                },
              ]
            : []),
        ],
      },
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        payments: true,
        items: {
          include: { extras: true, product: { select: { categoryId: true } } },
          orderBy: { id: 'asc' },
        },
        linkedTables: { select: { tableId: true } },
      },
      take: MAX_TODAY_OR_ACTIVE_ORDERS,
      orderBy: { timestamp: 'desc' },
    });
    return list.map((o) => this.mapOrder(o));
  }

  async findById(
    id: string,
    tx?: Prisma.TransactionClient,
  ): Promise<OrderEntity | null> {
    const found = await (tx ?? this.prisma).order.findUnique({
      where: { id },
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        payments: true,
        items: {
          include: { extras: true, product: { select: { categoryId: true } } },
          orderBy: { id: 'asc' },
        },
        linkedTables: { select: { tableId: true } },
      },
    });
    return found ? this.mapOrder(found) : null;
  }

  async create(
    data: {
      id?: string;
      shiftId?: string;
      customerId?: string;
      items: CartItemEntity[];
      subTotal?: number;
      discountAmount?: number;
      taxAmount?: number;
      total: number;
      status: import('../dto/order-status.dto').OrderStatusDto;
      timestamp: Date;
      customerSnapshotName?: string;
      customerAddress?: string;
      customerPhoneSnapshot?: string;
      customerRucSnapshot?: string;
      orderType?: import('../dto/order-type.dto').OrderTypeDto;
      cuponId?: number;
      discountId?: number;
      happyHourId?: number;
      payments?: {
        method: import('../dto/payment-method.dto').PaymentMethodDto;
        amount: number;
        reference?: string;
        methodConfigId?: string;
        methodSnapshotName?: string;
        methodType?: string;
        currency?: string;
        originalAmount?: number;
        exchangeRate?: number;
        commissionRate?: number;
        commissionAmount?: number;
        cashierId?: string;
        cashierSnapshotName?: string;
      }[];
      cashierId?: string;
      cashierSnapshotName?: string;
      waiterId?: string;
      waiterSnapshotName?: string;
      driverId?: string;
      isSentToKitchen?: boolean;
      linkedTables?: string[];
      customerTendered?: number;
      deliveryChange?: number;
      certificateSerials?: string[];
      parentOrderId?: string;
      splitAccountName?: string;
      splitMode?: string;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<OrderEntity> {
    const uniqueLinkedTables = Array.from(
      new Set((data.linkedTables ?? []).filter(Boolean)),
    );
    const opensTables = uniqueLinkedTables.length > 0 && !data.parentOrderId;
    if (
      !tx &&
      (opensTables ||
        this.syncOutbox?.isTransactionalOutboxActive(this.prisma))
    ) {
      return this.prisma.$transaction((transaction) =>
        this.create(data, transaction),
      );
    }
    if (opensTables && tx) {
      await lockOrderTables(tx, uniqueLinkedTables);
      // Abrir una cuenta desde su mesa principal también permite atender su reserva.
      await assertOrderTableDestinations(
        tx,
        uniqueLinkedTables,
        new Set([uniqueLinkedTables[0]]),
      );
    }

    const created = await (tx ?? this.prisma).order.create({
      data: {
        ...(data.id ? { id: data.id } : {}),
        shiftId: data.shiftId ?? null,
        customerId: data.customerId ?? null,
        subTotal: data.subTotal ?? null,
        discountAmount: data.discountAmount ?? null,
        taxAmount: data.taxAmount ?? null,
        total: data.total,
        status: toDbOrderStatus(data.status),
        timestamp: data.timestamp,

        customerSnapshotName: data.customerSnapshotName ?? null,
        customerAddress: data.customerAddress ?? null,
        customerPhoneSnapshot: data.customerPhoneSnapshot,
        customerRucSnapshot: data.customerRucSnapshot,
        orderType: data.orderType ? toDbOrderType(data.orderType) : undefined,
        cuponId: data.cuponId ?? null,
        discountId: data.discountId ?? null,
        happyHourId: data.happyHourId ?? null,
        customerTendered: data.customerTendered ?? null,
        deliveryChange: data.deliveryChange ?? null,
        pendingCertificateSerials: data.certificateSerials?.length
          ? (data.certificateSerials as Prisma.InputJsonValue)
          : undefined,
        parentOrderId: data.parentOrderId ?? null,
        splitAccountName: data.splitAccountName ?? null,
        splitMode: data.splitMode ?? null,
        ...(data.payments?.length
          ? {
              payments: {
                create: data.payments.map((p) => ({
                  method: toDbPaymentMethod(p.method),
                  amount: p.amount,
                  reference: p.reference,
                  methodConfigId: p.methodConfigId,
                  methodSnapshotName: p.methodSnapshotName,
                  methodType: p.methodType,
                  currency: p.currency,
                  originalAmount: p.originalAmount,
                  exchangeRate: p.exchangeRate,
                  commissionRate: p.commissionRate,
                  commissionAmount: p.commissionAmount,
                  cashierId: p.cashierId,
                  cashierSnapshotName: p.cashierSnapshotName,
                })),
              },
            }
          : {}),
        cashierId: data.cashierId ?? null,
        cashierSnapshotName: data.cashierSnapshotName ?? null,
        waiterId: data.waiterId ?? null,
        waiterSnapshotName: data.waiterSnapshotName ?? null,
        driverId: data.driverId ?? null,
        isSentToKitchen: data.isSentToKitchen ?? false,
        ...(uniqueLinkedTables.length
          ? {
              linkedTables: {
                create: uniqueLinkedTables.map((tableId) => ({ tableId })),
              },
            }
          : {}),

        items: {
          create: data.items.map((i) => ({
            productId: i.productId,
            name: i.name,
            price: i.price,
            size: i.size,
            quantity: i.quantity,
            note: i.note,
            kitchenModifiers: i.kitchenModifiers
              ? (i.kitchenModifiers as unknown as Prisma.InputJsonValue)
              : undefined,
            giftQuantity: i.giftQuantity ?? 0,
            giftReason: i.giftReason,
            splitTransferredFromParent: i.splitTransferredFromParent,
            isSentToKitchen: i.isSentToKitchen ?? false,
            requiresPreparation: i.requiresPreparation ?? true,
            sentAt: i.sentAt ? new Date(i.sentAt) : undefined,
            kitchenStatus: i.kitchenStatus
              ? toDbKitchenStatus(i.kitchenStatus)
              : undefined,
            kitchenId: i.kitchenId,
            isCombo: i.isCombo ?? false,
            comboSelections: i.comboSelections
              ? (i.comboSelections as unknown as Prisma.InputJsonValue)
              : undefined,
            extras: {
              create: i.extras.map((e) => ({ name: e.name, price: e.price })),
            },
          })),
        },
      },
      include: {
        payments: true,
        items: {
          include: { extras: true, product: { select: { categoryId: true } } },
          orderBy: { id: 'asc' },
        },
        linkedTables: { select: { tableId: true } },
      },
    });

    if (opensTables && tx) {
      await occupyOrderTables(tx, uniqueLinkedTables);
    }
    await this.syncOutbox?.recordOrderById(tx ?? this.prisma, created.id);
    return this.mapOrder(created);
  }

  async delete(id: string): Promise<void> {
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      await this.prisma.$transaction(async (tx) => {
        await tx.order.delete({ where: { id } });
        await this.syncOutbox?.recordOrderDeletion(tx, id);
      });
      return;
    }
    await this.prisma.order.delete({ where: { id } });
  }

  async update(
    id: string,
    data: {
      items?: CartItemEntity[];
      subTotal?: number | null;
      discountAmount?: number | null;
      taxAmount?: number | null;
      total?: number;
      status?: import('../dto/order-status.dto').OrderStatusDto;
      paidAt?: Date | null;
      shiftId?: string | null;
      customerId?: string | null;
      customerSnapshotName?: string | null;
      customerAddress?: string | null;
      customerPhoneSnapshot?: string;
      orderType?: import('../dto/order-type.dto').OrderTypeDto | null;
      cuponId?: number | null;
      discountId?: number | null;
      happyHourId?: number | null;
      payments?:
        | {
            method: import('../dto/payment-method.dto').PaymentMethodDto;
            amount: number;
            reference?: string;
            methodConfigId?: string;
            methodSnapshotName?: string;
            methodType?: string;
            currency?: string;
            originalAmount?: number;
            exchangeRate?: number;
            commissionRate?: number;
            commissionAmount?: number;
            cashierId?: string;
            cashierSnapshotName?: string;
          }[]
        | null;
      cashierId?: string | null;
      cashierSnapshotName?: string | null;
      waiterId?: string | null;
      waiterSnapshotName?: string | null;
      driverId?: string | null;
      cancelReason?: string | null;
      cancellationReasonId?: string | null;
      cancellationReasonLabel?: string | null;
      cancellationCategory?: string | null;
      cancellationCountsAsWaste?: boolean;
      cancellationWasPrepared?: boolean;
      cancellationRequiresSupervisor?: boolean;
      cancellationLossAmount?: number | null;
      cancelledById?: string | null;
      cancelledAt?: Date | null;
      isSentToKitchen?: boolean;
      linkedTables?: string[];
      customerTendered?: number | null;
      deliveryChange?: number | null;
      kitchenReadyAt?: Date | null;
      deliveryStartedAt?: Date | null;
      deliveredAt?: Date | null;
      deliverySlaAlertedAt?: Date | null;
      certificateSerials?: string[] | null;
      allowFinalSplitSettlement?: boolean;
      operationalItemsOnly?: boolean;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<OrderEntity> {
    if (!tx && this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      return this.prisma.$transaction((transaction) =>
        this.update(id, data, transaction),
      );
    }
    const updateData: Prisma.OrderUpdateInput = {
      subTotal: data.subTotal === undefined ? undefined : data.subTotal,
      discountAmount:
        data.discountAmount === undefined ? undefined : data.discountAmount,
      taxAmount: data.taxAmount === undefined ? undefined : data.taxAmount,
      total: data.total,
      status: data.status ? toDbOrderStatus(data.status) : undefined,
      paidAt: data.paidAt === undefined ? undefined : data.paidAt,
      shift:
        data.shiftId === undefined
          ? undefined
          : data.shiftId
            ? { connect: { id: data.shiftId } }
            : { disconnect: true },
      customer:
        data.customerId === undefined
          ? undefined
          : data.customerId
            ? { connect: { id: data.customerId } }
            : { disconnect: true },
      customerSnapshotName:
        data.customerSnapshotName === undefined
          ? undefined
          : data.customerSnapshotName,
      customerAddress:
        data.customerAddress === undefined ? undefined : data.customerAddress,
      customerPhoneSnapshot: data.customerPhoneSnapshot,
      orderType:
        data.orderType === undefined
          ? undefined
          : data.orderType
            ? toDbOrderType(data.orderType)
            : null,
      cupon:
        data.cuponId === undefined
          ? undefined
          : data.cuponId
            ? { connect: { id: data.cuponId } }
            : { disconnect: true },
      discount:
        data.discountId === undefined
          ? undefined
          : data.discountId
            ? { connect: { id: data.discountId } }
            : { disconnect: true },
      happyHour:
        data.happyHourId === undefined
          ? undefined
          : data.happyHourId
            ? { connect: { id: data.happyHourId } }
            : { disconnect: true },
      cashier:
        data.cashierId === undefined
          ? undefined
          : data.cashierId
            ? { connect: { id: data.cashierId } }
            : { disconnect: true },
      driver:
        data.driverId === undefined
          ? undefined
          : data.driverId
            ? { connect: { id: data.driverId } }
            : { disconnect: true },
      cashierSnapshotName:
        data.cashierSnapshotName === undefined
          ? undefined
          : data.cashierSnapshotName,
      waiter:
        data.waiterId === undefined
          ? undefined
          : data.waiterId
            ? { connect: { id: data.waiterId } }
            : { disconnect: true },
      waiterSnapshotName:
        data.waiterSnapshotName === undefined
          ? undefined
          : data.waiterSnapshotName,
      cancelReason:
        data.cancelReason === undefined ? undefined : data.cancelReason,
      cancellationReasonId:
        data.cancellationReasonId === undefined
          ? undefined
          : data.cancellationReasonId,
      cancellationReasonLabel:
        data.cancellationReasonLabel === undefined
          ? undefined
          : data.cancellationReasonLabel,
      cancellationCategory:
        data.cancellationCategory === undefined
          ? undefined
          : data.cancellationCategory,
      cancellationCountsAsWaste: data.cancellationCountsAsWaste,
      cancellationWasPrepared: data.cancellationWasPrepared,
      cancellationRequiresSupervisor: data.cancellationRequiresSupervisor,
      cancellationLossAmount:
        data.cancellationLossAmount === undefined
          ? undefined
          : data.cancellationLossAmount,
      cancelledBy:
        data.cancelledById === undefined
          ? undefined
          : data.cancelledById
            ? { connect: { id: data.cancelledById } }
            : { disconnect: true },
      cancelledAt:
        data.cancelledAt === undefined ? undefined : data.cancelledAt,
      isSentToKitchen: data.isSentToKitchen,
      customerTendered:
        data.customerTendered === undefined ? undefined : data.customerTendered,
      deliveryChange:
        data.deliveryChange === undefined ? undefined : data.deliveryChange,
      kitchenReadyAt:
        data.kitchenReadyAt === undefined ? undefined : data.kitchenReadyAt,
      deliveryStartedAt:
        data.deliveryStartedAt === undefined
          ? undefined
          : data.deliveryStartedAt,
      deliveredAt:
        data.deliveredAt === undefined ? undefined : data.deliveredAt,
      deliverySlaAlertedAt:
        data.deliverySlaAlertedAt === undefined
          ? undefined
          : data.deliverySlaAlertedAt,
      pendingCertificateSerials:
        data.certificateSerials === undefined
          ? undefined
          : data.certificateSerials && data.certificateSerials.length > 0
            ? data.certificateSerials
            : Prisma.DbNull,
    };

    if (data.payments) {
      updateData.payments = {
        deleteMany: {},
        create: data.payments.map((p) => ({
          method: toDbPaymentMethod(p.method),
          amount: p.amount,
          reference: p.reference,
          methodConfigId: p.methodConfigId,
          methodSnapshotName: p.methodSnapshotName,
          methodType: p.methodType,
          currency: p.currency,
          originalAmount: p.originalAmount,
          exchangeRate: p.exchangeRate,
          commissionRate: p.commissionRate,
          commissionAmount: p.commissionAmount,
          cashierId: p.cashierId,
          cashierSnapshotName: p.cashierSnapshotName,
        })),
      };
    }

    if (data.linkedTables) {
      const uniqueLinkedTables = Array.from(
        new Set(data.linkedTables.filter(Boolean)),
      );
      updateData.linkedTables = {
        deleteMany: {},
        create: uniqueLinkedTables.map((tableId) => ({ tableId })),
      };
    }

    if (data.items) {
      const existingItems = data.items.filter(
        (item): item is CartItemEntity & { id: number } =>
          item.id !== undefined,
      );
      const newItems = data.items.filter((item) => item.id === undefined);
      const currentExtrasByItemId = new Map<
        number,
        Array<{ name: string; price: number }>
      >();
      if (existingItems.length > 0) {
        const currentItems = await (tx ?? this.prisma).orderItem.findMany({
          where: {
            orderId: id,
            id: { in: existingItems.map((item) => item.id) },
          },
          select: {
            id: true,
            extras: { select: { name: true, price: true } },
          },
        });
        for (const item of currentItems) {
          currentExtrasByItemId.set(
            item.id,
            item.extras.map((extra) => ({
              name: extra.name,
              price: extra.price.toNumber(),
            })),
          );
        }
      }
      const extrasChanged = (item: CartItemEntity & { id: number }) => {
        const current = [...(currentExtrasByItemId.get(item.id) ?? [])].sort(
          (left, right) => left.name.localeCompare(right.name),
        );
        const next = [...item.extras].sort((left, right) =>
          left.name.localeCompare(right.name),
        );
        return (
          current.length !== next.length ||
          current.some(
            (extra, index) =>
              extra.name !== next[index]?.name ||
              Math.abs(extra.price - (next[index]?.price ?? 0)) > 0.001,
          )
        );
      };
      const itemData = (i: CartItemEntity) => ({
        productId: i.productId ?? null,
        name: i.name,
        price: i.price,
        size: i.size,
        quantity: i.quantity,
        note: i.note ?? null,
        kitchenModifiers: i.kitchenModifiers
          ? (i.kitchenModifiers as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
        giftQuantity: i.giftQuantity ?? 0,
        giftReason: i.giftReason ?? null,
        splitTransferredFromParent: i.splitTransferredFromParent,
        isSentToKitchen: i.isSentToKitchen ?? false,
        requiresPreparation: i.requiresPreparation ?? true,
        sentAt: i.sentAt ? new Date(i.sentAt) : null,
        kitchenStatus: i.kitchenStatus
          ? toDbKitchenStatus(i.kitchenStatus)
          : null,
        kitchenId: i.kitchenId ?? null,
        isCombo: i.isCombo ?? false,
        comboSelections: i.comboSelections
          ? (i.comboSelections as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
      });

      const isFinalOrderStatus =
        Boolean(data.operationalItemsOnly) ||
        (!data.allowFinalSplitSettlement &&
          (data.status === OrderStatusDto.paid ||
            data.status === OrderStatusDto.cancelled));

      updateData.items = isFinalOrderStatus
        ? {
            update: existingItems.map((i) => ({
              where: { id: i.id },
              data: {
                isSentToKitchen: i.isSentToKitchen ?? false,
                sentAt: i.sentAt ? new Date(i.sentAt) : null,
                kitchenStatus: i.kitchenStatus
                  ? toDbKitchenStatus(i.kitchenStatus)
                  : null,
                comboSelections: i.comboSelections
                  ? (i.comboSelections as unknown as Prisma.InputJsonValue)
                  : Prisma.DbNull,
              },
            })),
          }
        : {
            deleteMany:
              existingItems.length > 0
                ? { id: { notIn: existingItems.map((item) => item.id) } }
                : {},
            update: existingItems.map((i) => ({
              where: { id: i.id },
              data: {
                ...itemData(i),
                ...(extrasChanged(i)
                  ? {
                      extras: {
                        deleteMany: {},
                        create: i.extras.map((e) => ({
                          name: e.name,
                          price: e.price,
                        })),
                      },
                    }
                  : {}),
              },
            })),
            create: newItems.map((i) => ({
              ...itemData(i),
              extras: {
                create: i.extras.map((e) => ({ name: e.name, price: e.price })),
              },
            })),
          };
    }

    const updated = await (tx ?? this.prisma).order.update({
      where: { id },
      data: updateData,
      include: {
        payments: true,
        items: {
          include: { extras: true, product: { select: { categoryId: true } } },
          orderBy: { id: 'asc' },
        },
        linkedTables: { select: { tableId: true } },
      },
    });

    await this.syncOutbox?.recordOrderById(tx ?? this.prisma, updated.id);
    return this.mapOrder(updated);
  }

  async updateItemsKitchenStatus(
    params: {
      orderId: string;
      sentAt: Date;
      kitchenStatus: KitchenStatusDto;
      kitchenId?: string;
      itemId?: number;
    },
    externalTx?: Prisma.TransactionClient,
  ): Promise<void> {
    const execute = async (tx: Prisma.TransactionClient) => {
      // Serializa las estaciones que actualizan selecciones distintas del mismo
      // combo; sin este bloqueo una escritura podía borrar la de otra cocina.
      await tx.$queryRaw`
        SELECT id FROM "Order" WHERE id = ${params.orderId} FOR UPDATE
      `;

      const whereClause: Prisma.OrderItemWhereInput = {
        orderId: params.orderId,
        isSentToKitchen: true,
        sentAt: params.sentAt,
      };

      if (params.itemId !== undefined) {
        whereClause.id = params.itemId;
      } else if (params.kitchenId) {
        whereClause.OR = [{ kitchenId: params.kitchenId }, { isCombo: true }];
      }

      const items = await tx.orderItem.findMany({ where: whereClause });
      const regularItemIds = items
        .filter((item) => !item.isCombo || !Array.isArray(item.comboSelections))
        .map((item) => item.id);
      if (regularItemIds.length > 0) {
        await tx.orderItem.updateMany({
          where: { id: { in: regularItemIds } },
          data: { kitchenStatus: toDbKitchenStatus(params.kitchenStatus) },
        });
      }

      for (const item of items) {
        if (!item.isCombo || !Array.isArray(item.comboSelections)) continue;

        const selections =
          item.comboSelections as unknown as SelectedComboOptionEntity[];
        const updatedSelections = selections.map((sel) =>
          sel.requiresPreparation !== false &&
          (!params.kitchenId || sel.kitchenId === params.kitchenId)
            ? { ...sel, kitchenStatus: params.kitchenStatus }
            : sel,
        );
        const preparedSelections = updatedSelections.filter(
          (s) => s.requiresPreparation !== false,
        );
        if (preparedSelections.length === 0) continue;
        const allDelivered = preparedSelections.every(
          (s) => s.kitchenStatus === KitchenStatusDto.delivered,
        );
        const allReadyOrDelivered = preparedSelections.every(
          (s) =>
            s.kitchenStatus === KitchenStatusDto.ready ||
            s.kitchenStatus === KitchenStatusDto.delivered,
        );
        const anyPreparingOrReady = preparedSelections.some(
          (s) =>
            s.kitchenStatus === KitchenStatusDto.preparing ||
            s.kitchenStatus === KitchenStatusDto.ready,
        );

        const overallStatus = allDelivered
          ? KitchenStatusDto.delivered
          : allReadyOrDelivered
            ? KitchenStatusDto.ready
            : anyPreparingOrReady
              ? KitchenStatusDto.preparing
              : KitchenStatusDto.pending;

        await tx.orderItem.update({
          where: { id: item.id },
          data: {
            kitchenStatus: toDbKitchenStatus(overallStatus),
            comboSelections:
              updatedSelections as unknown as Prisma.InputJsonValue,
          },
        });
      }
      await this.syncOutbox?.recordOrderById(tx, params.orderId);
    };

    if (externalTx) {
      await execute(externalTx);
      return;
    }

    await this.prisma.$transaction(execute);
  }

  async updateOperationalStatus(
    id: string,
    data: {
      status: import('../dto/order-status.dto').OrderStatusDto;
      kitchenReadyAt?: Date;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<Date> {
    if (!tx && this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      return this.prisma.$transaction((transaction) =>
        this.updateOperationalStatus(id, data, transaction),
      );
    }
    const updated = await (tx ?? this.prisma).order.update({
      where: { id },
      data: {
        status: toDbOrderStatus(data.status),
        kitchenReadyAt: data.kitchenReadyAt,
      },
      select: { updatedAt: true },
    });
    await this.syncOutbox?.recordOrderById(tx ?? this.prisma, id);
    return updated.updatedAt;
  }

  private mapOrder(o: {
    id: string;
    subTotal: Prisma.Decimal | null;
    discountAmount: Prisma.Decimal | null;
    taxAmount: Prisma.Decimal | null;
    total: Prisma.Decimal;
    status: import('@prisma/client').OrderStatus;
    timestamp: Date;
    updatedAt: Date;
    paidAt: Date | null;
    shiftId: string | null;
    parentOrderId: string | null;
    splitAccountName: string | null;
    splitMode: string | null;
    couponConsumptionRecorded: boolean;
    pendingCertificateSerials: Prisma.JsonValue | null;
    invoiceCorrelativoId: string | null;
    invoiceDocumentType: import('@prisma/client').DocumentType | null;
    invoiceResolutionNumber: string | null;
    invoicePrefix: string | null;
    invoiceIssuedNumber: number | null;
    invoiceNumber: string | null;
    invoiceIssuedAt: Date | null;
    customerSnapshotName: string | null;
    customerId?: string | null;
    customer?: { id: string; name: string; phone: string | null } | null;
    customerAddress: string | null;
    customerPhoneSnapshot?: string | null;
    customerRucSnapshot?: string | null;
    orderType: import('@prisma/client').OrderType | null;
    driverId: string | null;
    waiterId: string | null;
    waiterSnapshotName: string | null;
    cuponId: number | null;
    discountId: number | null;
    happyHourId: number | null;
    cashierId?: string | null;
    cashierSnapshotName: string | null;
    cancelReason: string | null;
    cancellationReasonId: string | null;
    cancellationReasonLabel: string | null;
    cancellationCategory: string | null;
    cancellationCountsAsWaste: boolean;
    cancellationWasPrepared: boolean;
    cancellationRequiresSupervisor: boolean;
    cancellationLossAmount: Prisma.Decimal | null;
    cancelledById: string | null;
    cancelledAt: Date | null;
    isSentToKitchen: boolean;
    linkedTables: Array<{ tableId: string }>;
    payments: Array<{
      id: number;
      method: import('@prisma/client').PaymentMethod;
      amount: Prisma.Decimal;
      reference: string | null;
      methodConfigId: string | null;
      methodSnapshotName: string | null;
      methodType: string | null;
      currency: string | null;
      originalAmount: Prisma.Decimal | null;
      exchangeRate: Prisma.Decimal | null;
      commissionRate: Prisma.Decimal | null;
      commissionAmount: Prisma.Decimal | null;
      cashierId: string | null;
      cashierSnapshotName: string | null;
      createdAt: Date;
    }>;
    items: Array<{
      id: number;
      productId: string | null;
      name: string;
      price: Prisma.Decimal;
      size: string;
      quantity: number;
      note: string | null;
      kitchenModifiers: Prisma.JsonValue | null;
      giftQuantity: number;
      giftReason: string | null;
      splitTransferredFromParent?: boolean | null;
      isSentToKitchen: boolean;
      requiresPreparation?: boolean;
      sentAt: Date | null;
      kitchenStatus: KitchenStatus | null;
      kitchenId: string | null;
      isCombo?: boolean | null;
      comboSelections?: any;
      product: { categoryId: string } | null;
      extras: Array<{ id: number; name: string; price: Prisma.Decimal }>;
    }>;
    customerTendered: Prisma.Decimal | null;
    deliveryChange: Prisma.Decimal | null;
    kitchenReadyAt: Date | null;
    deliveryStartedAt: Date | null;
    deliveredAt: Date | null;
    deliverySlaAlertedAt: Date | null;
  }): OrderEntity {
    return {
      id: o.id,
      payments: o.payments.map((p) => ({
        id: p.id,
        method: fromDbPaymentMethod(p.method),
        amount: p.amount.toNumber(),
        reference: p.reference ?? undefined,
        methodConfigId: p.methodConfigId ?? undefined,
        methodSnapshotName: p.methodSnapshotName ?? undefined,
        methodType: p.methodType ?? undefined,
        currency: p.currency ?? undefined,
        originalAmount: p.originalAmount?.toNumber(),
        exchangeRate: p.exchangeRate?.toNumber(),
        commissionRate: p.commissionRate?.toNumber(),
        commissionAmount: p.commissionAmount?.toNumber(),
        cashierId: p.cashierId ?? undefined,
        cashierSnapshotName: p.cashierSnapshotName ?? undefined,
        createdAt: p.createdAt,
      })),
      items: o.items.map((i) => ({
        id: i.id,
        productId: i.productId ?? undefined,
        categoryId: i.product?.categoryId,
        name: i.name,
        price: i.price.toNumber(),
        size: i.size,
        quantity: i.quantity,
        extras: i.extras.map((e) => ({
          name: e.name,
          price: e.price.toNumber(),
        })),
        note: i.note ?? undefined,
        kitchenModifiers: Array.isArray(i.kitchenModifiers)
          ? (i.kitchenModifiers as unknown as CartItemEntity['kitchenModifiers'])
          : undefined,
        giftQuantity: i.giftQuantity,
        giftReason: i.giftReason ?? undefined,
        splitTransferredFromParent: i.splitTransferredFromParent ?? undefined,
        isSentToKitchen: i.isSentToKitchen,
        requiresPreparation: i.requiresPreparation,
        sentAt: i.sentAt ? i.sentAt.getTime() : undefined,
        kitchenStatus: i.kitchenStatus
          ? fromDbKitchenStatus(i.kitchenStatus)
          : undefined,
        kitchenId: i.kitchenId ?? undefined,
        isCombo: Boolean(i.isCombo),
        comboSelections: Array.isArray(i.comboSelections)
          ? (i.comboSelections as unknown as SelectedComboOptionEntity[])
          : undefined,
      })),
      subTotal: o.subTotal ? o.subTotal.toNumber() : undefined,
      discountAmount: o.discountAmount
        ? o.discountAmount.toNumber()
        : undefined,
      taxAmount: o.taxAmount ? o.taxAmount.toNumber() : undefined,
      total: o.total.toNumber(),
      status: fromDbOrderStatus(o.status),
      timestamp: o.timestamp,
      updatedAt: o.updatedAt,
      paidAt: o.paidAt ?? undefined,
      shiftId: o.shiftId ?? undefined,
      parentOrderId: o.parentOrderId ?? undefined,
      splitAccountName: o.splitAccountName ?? undefined,
      splitMode: o.splitMode ?? undefined,
      couponConsumptionRecorded: o.couponConsumptionRecorded,
      customerId: o.customerId ?? o.customer?.id ?? undefined,
      customerSnapshotName:
        o.customerSnapshotName ?? o.customer?.name ?? undefined,
      customerPhone: o.customerPhoneSnapshot ?? o.customer?.phone ?? undefined,
      customerRuc: o.customerRucSnapshot ?? undefined,
      customerAddress: o.customerAddress ?? undefined,
      orderType: o.orderType ? fromDbOrderType(o.orderType) : undefined,
      driverId: o.driverId ?? undefined,
      waiterId: o.waiterId ?? undefined,
      waiterSnapshotName: o.waiterSnapshotName ?? undefined,
      cuponId: o.cuponId ?? undefined,
      discountId: o.discountId ?? undefined,
      happyHourId: o.happyHourId ?? undefined,
      certificateSerials: Array.isArray(o.pendingCertificateSerials)
        ? o.pendingCertificateSerials.filter(
            (serial): serial is string => typeof serial === 'string',
          )
        : undefined,
      cashierId: o.cashierId ?? undefined,
      cashierSnapshotName: o.cashierSnapshotName ?? undefined,
      cancelReason: o.cancelReason ?? undefined,
      cancellationReasonId: o.cancellationReasonId ?? undefined,
      cancellationReasonLabel: o.cancellationReasonLabel ?? undefined,
      cancellationCategory: o.cancellationCategory ?? undefined,
      cancellationCountsAsWaste: o.cancellationCountsAsWaste,
      cancellationWasPrepared: o.cancellationWasPrepared,
      cancellationRequiresSupervisor: o.cancellationRequiresSupervisor,
      cancellationLossAmount: o.cancellationLossAmount?.toNumber() ?? undefined,
      cancelledById: o.cancelledById ?? undefined,
      cancelledAt: o.cancelledAt ?? undefined,
      isSentToKitchen: o.isSentToKitchen,
      linkedTables: o.linkedTables.map((t) => t.tableId),
      customerTendered: o.customerTendered
        ? o.customerTendered.toNumber()
        : undefined,
      deliveryChange: o.deliveryChange
        ? o.deliveryChange.toNumber()
        : undefined,
      kitchenReadyAt: o.kitchenReadyAt ?? undefined,
      deliveryStartedAt: o.deliveryStartedAt ?? undefined,
      deliveredAt: o.deliveredAt ?? undefined,
      deliverySlaAlertedAt: o.deliverySlaAlertedAt ?? undefined,
      invoice:
        o.invoiceCorrelativoId &&
        o.invoiceDocumentType &&
        o.invoiceResolutionNumber &&
        o.invoicePrefix !== null &&
        o.invoiceIssuedNumber !== null &&
        o.invoiceNumber &&
        o.invoiceIssuedAt
          ? {
              correlativoId: o.invoiceCorrelativoId,
              documentType: o.invoiceDocumentType,
              resolutionNumber: o.invoiceResolutionNumber,
              prefix: o.invoicePrefix,
              issuedNumber: o.invoiceIssuedNumber,
              invoiceNumber: o.invoiceNumber,
              issuedAt: o.invoiceIssuedAt,
            }
          : undefined,
    };
  }
}
