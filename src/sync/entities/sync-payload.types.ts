import type { UserRole, WeekDay } from '@prisma/client';

export const SYNC_CONTRACT_VERSION = 1;

export const SYNC_ENTITY_TYPES = [
  'ORDER',
  'SHIFT',
  'CASH_EXPENSE',
  'CORRELATIVO',
  'KITCHEN',
  'CATEGORY',
  'PRODUCT',
  'MESA',
  'APP_CONFIG',
  'PROMOTION',
  'ACCESS_ROLE',
  'USER',
  'CUSTOMER',
] as const;

export type SyncEntityType = (typeof SYNC_ENTITY_TYPES)[number];

export type SyncOperationType =
  | 'UPSERT'
  | 'FINALIZE'
  | 'CANCEL'
  | 'CLOSE'
  | 'DELETE';

export interface CorrelativoSyncPayloadV1 {
  id: string;
  documentType: 'FACTURA';
  resolutionNumber: string;
  prefix: string;
  startNumber: number;
  endNumber: number;
  currentNumber: number;
  issueDate: string;
  expirationDate: string;
  status: 'ACTIVO' | 'AGOTADO' | 'VENCIDO' | 'RESERVADO';
  createdAt: string;
}

export interface ShiftSyncPayloadV1 {
  id: string;
  startTime: string;
  endTime: string | null;
  openingAmount: string;
  closingAmount: string | null;
  cashSales: string;
  cardSales: string;
  appSales: string;
  totalSales: string;
  expectedCash: string | null;
  totalExpensesSnapshot: string | null;
  cashDifference: string | null;
  declaredCardAmount: string | null;
  cardDifference: string | null;
  declaredAppAmount: string | null;
  appDifference: string | null;
  totalDeclaredAmount: string | null;
  totalDifference: string | null;
  discrepancyReason: string | null;
  authorizedById: string | null;
  authorizedBySnapshotName: string | null;
  authorizedByRole: string | null;
  denominationBreakdown: unknown;
  paymentBreakdown: unknown;
  totalPaymentCommission: string | null;
  netSales: string | null;
  status: 'OPEN' | 'CLOSED';
  closeType: 'HANDOVER' | 'END_OF_DAY' | null;
  notes: string | null;
  cashierId: string | null;
  cashRegisterSnapshotName: string | null;
  cashierSnapshotName: string;
  createdAt: string;
  updatedAt: string;
}

export interface CashExpenseSyncPayloadV1 {
  id: string;
  shiftId: string;
  amount: string;
  category: string;
  reason: string;
  voucherNumber: string | null;
  notes: string | null;
  cashierId: string | null;
  cashierSnapshotName: string;
  createdAt: string;
  updatedAt: string;
  shiftSnapshot?: ShiftSyncPayloadV1 | null;
}

export interface OrderItemExtraSyncPayloadV1 {
  syncId: string;
  name: string;
  price: string;
}

export interface OrderItemSyncPayloadV1 {
  syncId: string;
  productId: string | null;
  name: string;
  price: string;
  size: string;
  quantity: number;
  note: string | null;
  kitchenModifiers: unknown;
  giftQuantity: number;
  giftReason: string | null;
  splitTransferredFromParent: boolean | null;
  isSentToKitchen: boolean;
  sentAt: string | null;
  kitchenStatus: 'PENDING' | 'PREPARING' | 'READY' | 'DELIVERED' | null;
  requiresPreparation: boolean;
  kitchenId: string | null;
  isCombo: boolean;
  comboSelections: unknown;
  createdAt: string;
  updatedAt: string;
  extras: OrderItemExtraSyncPayloadV1[];
}

export interface PaymentSyncPayloadV1 {
  syncId: string;
  method: 'EFECTIVO' | 'TARJETA' | 'APP';
  amount: string;
  reference: string | null;
  methodConfigId: string | null;
  methodSnapshotName: string | null;
  methodType: string | null;
  currency: string | null;
  originalAmount: string | null;
  exchangeRate: string | null;
  commissionRate: string | null;
  commissionAmount: string | null;
  cashierId: string | null;
  cashierSnapshotName: string | null;
  createdAt: string;
}

export interface CustomerSyncSummaryV1 {
  id: string;
  name: string;
  phone: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerContactSyncV1 {
  id: string;
  isDefault: boolean;
  lastUsed: string;
  createdAt: string;
}

export interface CustomerSyncPayloadV1 extends CustomerSyncSummaryV1 {
  phones: Array<CustomerContactSyncV1 & { phone: string }>;
  addresses: Array<CustomerContactSyncV1 & { address: string }>;
}

export interface OrderSyncPayloadV1 {
  id: string;
  deleted?: boolean;
  subTotal: string | null;
  discountAmount: string | null;
  taxAmount: string | null;
  total: string;
  status:
    | 'PENDING'
    | 'PREPARING'
    | 'READY'
    | 'DELIVERED'
    | 'PAID'
    | 'CANCELLED';
  timestamp: string;
  createdAt: string;
  updatedAt: string;
  paidAt: string | null;
  orderType: 'LOCAL' | 'LLEVAR' | 'DELIVERY' | null;
  isSentToKitchen: boolean;
  customerTendered: string | null;
  deliveryChange: string | null;
  kitchenReadyAt: string | null;
  deliveryStartedAt: string | null;
  deliveredAt: string | null;
  deliverySlaAlertedAt: string | null;
  cashierId: string | null;
  cashierSnapshotName: string | null;
  waiterId: string | null;
  waiterSnapshotName: string | null;
  driverId: string | null;
  customerId: string | null;
  customerSnapshotName: string | null;
  customerPhoneSnapshot: string | null;
  /** Ausente en eventos de versiones anteriores. */
  customerRucSnapshot?: string | null;
  customerAddress: string | null;
  shiftId: string | null;
  parentOrderId: string | null;
  splitAccountName: string | null;
  splitMode: string | null;
  couponConsumptionRecorded: boolean;
  pendingCertificateSerials: unknown;
  cuponCode: string | null;
  discountSyncId: string | null;
  happyHourSyncId: string | null;
  invoiceCorrelativoId: string | null;
  invoiceDocumentType: 'FACTURA' | null;
  invoiceResolutionNumber: string | null;
  invoicePrefix: string | null;
  invoiceIssuedNumber: number | null;
  invoiceNumber: string | null;
  invoiceIssuedAt: string | null;
  cancelReason: string | null;
  cancellationReasonId: string | null;
  cancellationReasonLabel: string | null;
  cancellationCategory: string | null;
  cancellationCountsAsWaste: boolean;
  cancellationWasPrepared: boolean;
  cancellationRequiresSupervisor: boolean;
  cancellationLossAmount: string | null;
  cancelledAt: string | null;
  cancelledById: string | null;
  linkedTableIds: string[];
  items: OrderItemSyncPayloadV1[];
  payments: PaymentSyncPayloadV1[];
  shiftSnapshot?: ShiftSyncPayloadV1 | null;
  correlativoSnapshot?: CorrelativoSyncPayloadV1 | null;
  customerSnapshot?: CustomerSyncSummaryV1 | null;
}

export interface OrderDeleteSyncPayloadV1 {
  id: string;
  deleted: true;
  deletedAt: string;
}

export interface KitchenSyncPayloadV1 {
  id: string;
  deleted?: boolean;
  name: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CategoryExtraSyncPayloadV1 {
  id: string;
  name: string;
  isActive: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  prices: Array<{
    id: string;
    size: string;
    price: string;
  }>;
}

export interface CategorySyncPayloadV1 {
  id: string;
  label: string;
  icon: string | null;
  kitchenId: string | null;
  requiresPreparation: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  extras: CategoryExtraSyncPayloadV1[];
}

export interface ProductSyncPayloadV1 {
  id: string;
  categoryId: string;
  name: string;
  description: string | null;
  hasMultipleSizes: boolean;
  isCombo: boolean;
  comboPrice: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  prices: Array<{
    id: string;
    size: string;
    price: string;
  }>;
  comboGroups: Array<{
    id: string;
    name: string;
    requiredCount: number;
    createdAt: string;
    updatedAt: string;
    options: Array<{
      id: string;
      itemProductId: string;
      size: string | null;
      extraPrice: string;
      createdAt: string;
      updatedAt: string;
    }>;
  }>;
}

export interface MesaSyncPayloadV1 {
  id: string;
  deleted?: boolean;
  floor: number;
  number: number;
  estado: 'DISPONIBLE' | 'RESERVADO' | 'OCUPADO';
  isActive: boolean;
  reservationName: string | null;
  reservationAmount: string | null;
  reservationTime: string | null;
  expirationTime: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AppConfigSyncPayloadV1 {
  id: string;
  data: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface PromotionSyncPayloadV1 {
  kind: 'DISCOUNT' | 'HAPPY_HOUR' | 'COUPON' | 'CERTIFICATE';
  syncKey: string;
  name?: string;
  code?: string;
  serial?: string;
  origin?: string;
  description?: string | null;
  status?: string;
  manualStatus?: 'ACTIVO' | 'INACTIVO';
  certificateStatus?: 'DISPONIBLE' | 'ENTREGADO' | 'ANULADO';
  discountType?: 'PORCENTAJE' | 'MONTO_FIJO';
  promotionType?: 'DOSXUNO' | 'PORCENTAJE' | 'MONTO_FIJO';
  discountValue?: string | null;
  promotionValue?: string | null;
  amount?: string | null;
  appliesTo?: string | null;
  startMinutes?: number;
  endMinutes?: number;
  daysOfWeek?: string[];
  maxUses?: number;
  currentUses?: number;
  expiresDate?: string | null;
  issueDate?: string | null;
  redeemedAt?: string | null;
  redeemedOrderId?: string | null;
  productIds?: string[];
  categoryIds?: string[];
  certificateItems?: Array<{
    productId: string;
    quantity: number;
  }>;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

/** Se identifica por `code`: los UUID de los roles son propios de cada servidor. */
export interface AccessRoleSyncPayloadV1 {
  code: string;
  deleted?: boolean;
  name: string;
  description: string | null;
  baseRole: UserRole;
  isSystem: boolean;
  isActive: boolean;
  permissionCodes: string[];
}

/** Sólo viaja en el envío HTTPS; nunca se guarda en SyncOutboxEvent. */
export interface UserCredentialsSyncV1 {
  passwordHash: string | null;
  pinHash: string | null;
  pinLookup: string | null;
  pinPepperFingerprint: string | null;
  /** Ausente en servidores anteriores. Con `secret: null` la cuenta no lo usa. */
  secondFactor?: { secret: string | null; recovery: string[] };
}

export interface UserSyncPayloadV1 {
  id: string;
  deleted?: boolean;
  username: string;
  email: string | null;
  firstName: string;
  lastName: string;
  role: UserRole;
  accessRoleCode: string | null;
  isActive: boolean;
  themePreference: string;
  workDays: WeekDay[];
  createdAt: string;
  extraDays: Array<{ date: string; notes: string | null }>;
  waiterZones: Array<{ day: WeekDay; floor: number }>;
  kitchenAssignments: Array<{ kitchenId: string; dayOfWeek: WeekDay }>;
  credentials?: UserCredentialsSyncV1;
}

export const NON_REPLICATED_APP_CONFIG_IDS = new Set([
  'backup_config',
  'backup_runtime_status',
  'cloud_copy_state',
  'access_control_baseline_v2',
]);
