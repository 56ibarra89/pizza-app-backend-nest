import type { OrderStatusDto } from '../dto/order-status.dto';
import type { OrderTypeDto } from '../dto/order-type.dto';
import type { PaymentMethodDto } from '../dto/payment-method.dto';
import type { CartItemEntity } from './order-item.entity';
import type { DocumentType } from '@prisma/client';

export interface PaymentEntity {
  id: number;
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
  cashierId?: string;
  cashierSnapshotName?: string;
  createdAt: Date;
}

export interface OrderEntity {
  id: string;
  items: CartItemEntity[];
  payments: PaymentEntity[];
  subTotal?: number;
  discountAmount?: number;
  taxAmount?: number;
  total: number;
  status: OrderStatusDto;
  timestamp: Date;
  updatedAt?: Date;
  paidAt?: Date;
  shiftId?: string;
  parentOrderId?: string;
  splitAccountName?: string;
  splitMode?: string;
  couponConsumptionRecorded?: boolean;

  customerSnapshotName?: string;
  customerPhone?: string;
  customerRuc?: string;
  customerId?: string;
  customerAddress?: string;
  orderType?: OrderTypeDto;
  driverId?: string;
  waiterId?: string;
  waiterSnapshotName?: string;
  cuponId?: number;
  discountId?: number;
  happyHourId?: number;
  certificateSerials?: string[];

  cashierId?: string;
  cashierSnapshotName?: string;
  customerTendered?: number;
  deliveryChange?: number;
  kitchenReadyAt?: Date;
  deliveryStartedAt?: Date;
  deliveredAt?: Date;
  deliverySlaAlertedAt?: Date;
  isSentToKitchen?: boolean;
  linkedTables?: string[];

  cancelReason?: string;
  cancellationReasonId?: string;
  cancellationReasonLabel?: string;
  cancellationCategory?: string;
  cancellationCountsAsWaste?: boolean;
  cancellationWasPrepared?: boolean;
  cancellationRequiresSupervisor?: boolean;
  cancellationLossAmount?: number;
  cancelledById?: string;
  cancelledAt?: Date;

  invoice?: {
    correlativoId: string;
    documentType: DocumentType;
    resolutionNumber: string;
    prefix: string;
    issuedNumber: number;
    invoiceNumber: string;
    issuedAt: Date;
  };
}
