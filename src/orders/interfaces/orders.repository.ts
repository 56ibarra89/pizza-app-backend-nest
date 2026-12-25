import type { OrderEntity } from '../entities/order.entity';
import type { CartItemEntity } from '../entities/order-item.entity';
import type { OrderStatusDto } from '../dto/order-status.dto';
import type { OrderTypeDto } from '../dto/order-type.dto';
import type { PaymentMethodDto } from '../dto/payment-method.dto';
import type { KitchenStatusDto } from '../dto/kitchen-status.dto';
import type { Prisma } from '@prisma/client';

export const ORDERS_REPOSITORY = Symbol('ORDERS_REPOSITORY');

export interface OrderHistoryPaymentOption {
  id: string;
  name: string;
}

export interface OrderHistoryPage {
  items: OrderEntity[];
  total: number;
  paymentMethodOptions: OrderHistoryPaymentOption[];
}

export interface IOrdersRepository {
  listTodayOrActive(
    now: Date,
    filters?: { driverId?: string; kitchenId?: string; limit?: number; deliveryOnly?: boolean },
  ): Promise<OrderEntity[]>;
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
  }): Promise<OrderHistoryPage>;
  listByDriverAndDate(
    driverId: string,
    startDate: Date,
    endDate: Date,
  ): Promise<OrderEntity[]>;
  findById(
    id: string,
    tx?: Prisma.TransactionClient,
  ): Promise<OrderEntity | null>;

  create(
    data: {
      id?: string;
      shiftId?: string;
      customerId?: string;
      items: CartItemEntity[];
      subTotal?: number;
      discountAmount?: number;
      taxAmount?: number;
      total: number;
      status: OrderStatusDto;
      timestamp: Date;
      customerSnapshotName?: string;
      customerAddress?: string;
      customerPhoneSnapshot?: string;
      customerRucSnapshot?: string;
      orderType?: OrderTypeDto;
      cuponId?: number;
      discountId?: number;
      happyHourId?: number;
      payments?: Array<{
        method: PaymentMethodDto;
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
      }>;
      cashierId?: string;
      cashierSnapshotName?: string;
      waiterId?: string;
      waiterSnapshotName?: string;
      isSentToKitchen?: boolean;
      linkedTables?: string[];
      driverId?: string;
      customerTendered?: number;
      deliveryChange?: number;
      certificateSerials?: string[];
      parentOrderId?: string;
      splitAccountName?: string;
      splitMode?: string;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<OrderEntity>;

  delete(id: string): Promise<void>;

  update(
    id: string,
    data: {
      items?: CartItemEntity[];
      subTotal?: number | null;
      discountAmount?: number | null;
      taxAmount?: number | null;
      total?: number;
      status?: OrderStatusDto;
      paidAt?: Date | null;
      shiftId?: string | null;
      customerId?: string | null;
      customerSnapshotName?: string | null;
      customerAddress?: string | null;
      customerPhoneSnapshot?: string;
      orderType?: OrderTypeDto | null;
      cuponId?: number | null;
      discountId?: number | null;
      happyHourId?: number | null;
      payments?: Array<{
        method: PaymentMethodDto;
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
      }> | null;
      cashierId?: string | null;
      cashierSnapshotName?: string | null;
      waiterId?: string | null;
      waiterSnapshotName?: string | null;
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
      driverId?: string | null;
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
  ): Promise<OrderEntity>;

  updateItemsKitchenStatus(
    params: {
      orderId: string;
      sentAt: Date;
      kitchenStatus: KitchenStatusDto;
      kitchenId?: string;
      itemId?: number;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<void>;

  updateOperationalStatus(
    id: string,
    data: { status: OrderStatusDto; kitchenReadyAt?: Date },
    tx?: Prisma.TransactionClient,
  ): Promise<Date>;
}
