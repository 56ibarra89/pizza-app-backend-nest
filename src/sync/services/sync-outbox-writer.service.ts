import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { getBusinessDateParts } from '../../common/time/business-time.util';
import {
  NON_REPLICATED_APP_CONFIG_IDS,
  SYNC_CONTRACT_VERSION,
  type AccessRoleSyncPayloadV1,
  type AppConfigSyncPayloadV1,
  type CashExpenseSyncPayloadV1,
  type CategorySyncPayloadV1,
  type CorrelativoSyncPayloadV1,
  type CustomerSyncPayloadV1,
  type KitchenSyncPayloadV1,
  type MesaSyncPayloadV1,
  type OrderDeleteSyncPayloadV1,
  type OrderSyncPayloadV1,
  type ProductSyncPayloadV1,
  type PromotionSyncPayloadV1,
  type ShiftSyncPayloadV1,
  type SyncEntityType,
  type SyncOperationType,
  type UserSyncPayloadV1,
} from '../entities/sync-payload.types';
import { SyncConfigService } from './sync-config.service';
import { WriteAuthorityService } from './write-authority.service';

type OutboxCapableClient = Partial<Prisma.TransactionClient> & {
  $transaction?: unknown;
  syncOutboxEvent?: {
    create?: (args: {
      data: Prisma.SyncOutboxEventCreateInput;
    }) => Promise<unknown>;
  };
};

function toDecimalStr(
  value: Prisma.Decimal | number | string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value.toFixed(2);
  return value.toString();
}

function toHighPrecisionStr(
  value: Prisma.Decimal | number | string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' ? String(value) : value.toString();
}

function toDateObj(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toIsoStr(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return toDateObj(value).toISOString();
}

@Injectable()
export class SyncOutboxWriterService {
  constructor(
    private readonly syncConfig: SyncConfigService,
    @Optional() private readonly writeAuthority?: WriteAuthorityService,
  ) {}

  private isCaptureEnabled(): boolean {
    if (this.writeAuthority) {
      return this.writeAuthority.isOutboxCaptureActiveForCurrentMode();
    }
    return this.syncConfig.isOutboxCaptureEnabled();
  }

  isTransactionalOutboxActive(client?: unknown): boolean {
    if (!client || !this.isCaptureEnabled()) return false;
    const candidate = client as OutboxCapableClient;
    return (
      typeof candidate.syncOutboxEvent?.create === 'function' &&
      typeof candidate.$transaction === 'function'
    );
  }

  private canRecord(
    tx: OutboxCapableClient | undefined,
    catalog = false,
  ): tx is Prisma.TransactionClient {
    return Boolean(
      tx &&
        this.isCaptureEnabled() &&
        (catalog || !this.syncConfig.isCatalogOnly()) &&
        typeof tx.syncOutboxEvent?.create === 'function',
    );
  }

  // Usuarios y roles se administran en el servidor que vende; en contingencia no se modifican.
  private canRecordAccounts(
    tx: OutboxCapableClient | undefined,
  ): tx is Prisma.TransactionClient {
    return (
      this.canRecord(tx) &&
      (this.syncConfig.getRole() === 'sender' ||
        Boolean(this.writeAuthority?.isCloudPrimary?.()))
    );
  }

  private async enqueue(
    tx: Prisma.TransactionClient,
    params: {
      entityType: SyncEntityType;
      entityId: string;
      operation: SyncOperationType;
      entityVersionAt: Date;
      businessDateRef: Date;
      payload: unknown;
    },
  ): Promise<void> {
    if (
      params.operation !== 'DELETE' &&
      (this.syncConfig.capturesOnlyDeletions?.() ||
        this.writeAuthority?.capturesOnlyDeletions?.())
    ) {
      return;
    }
    await tx.syncOutboxEvent.create({
      data: {
        originId: this.syncConfig.getOriginId(),
        generation:
          this.writeAuthority?.getEffectiveGeneration() ??
          this.syncConfig.getGeneration(),
        schemaVersion: SYNC_CONTRACT_VERSION,
        entityType: params.entityType,
        entityId: params.entityId,
        operation: params.operation,
        entityVersionAt: params.entityVersionAt,
        businessDate: getBusinessDateParts(params.businessDateRef).ymd,
        payload: params.payload as Prisma.InputJsonValue,
      },
    });
  }

  serializeShift(shift: {
    id: string;
    startTime: Date | string;
    endTime: Date | string | null;
    openingAmount: Prisma.Decimal | number | string;
    closingAmount: Prisma.Decimal | number | string | null;
    cashSales: Prisma.Decimal | number | string;
    cardSales: Prisma.Decimal | number | string;
    appSales: Prisma.Decimal | number | string;
    totalSales: Prisma.Decimal | number | string;
    expectedCash: Prisma.Decimal | number | string | null;
    totalExpensesSnapshot: Prisma.Decimal | number | string | null;
    cashDifference: Prisma.Decimal | number | string | null;
    declaredCardAmount: Prisma.Decimal | number | string | null;
    cardDifference: Prisma.Decimal | number | string | null;
    declaredAppAmount: Prisma.Decimal | number | string | null;
    appDifference: Prisma.Decimal | number | string | null;
    totalDeclaredAmount: Prisma.Decimal | number | string | null;
    totalDifference: Prisma.Decimal | number | string | null;
    discrepancyReason: string | null;
    authorizedById: string | null;
    authorizedBySnapshotName: string | null;
    authorizedByRole: string | null;
    denominationBreakdown: Prisma.JsonValue | null;
    paymentBreakdown: Prisma.JsonValue | null;
    totalPaymentCommission: Prisma.Decimal | number | string | null;
    netSales: Prisma.Decimal | number | string | null;
    status: 'OPEN' | 'CLOSED';
    closeType: 'HANDOVER' | 'END_OF_DAY' | null;
    notes: string | null;
    cashierId: string | null;
    cashRegisterSnapshotName: string | null;
    cashierSnapshotName: string;
    createdAt: Date | string;
    updatedAt: Date | string;
  }): ShiftSyncPayloadV1 {
    return {
      id: shift.id,
      startTime: toDateObj(shift.startTime).toISOString(),
      endTime: toIsoStr(shift.endTime),
      openingAmount: toDecimalStr(shift.openingAmount) ?? '0.00',
      closingAmount: toDecimalStr(shift.closingAmount),
      cashSales: toDecimalStr(shift.cashSales) ?? '0.00',
      cardSales: toDecimalStr(shift.cardSales) ?? '0.00',
      appSales: toDecimalStr(shift.appSales) ?? '0.00',
      totalSales: toDecimalStr(shift.totalSales) ?? '0.00',
      expectedCash: toDecimalStr(shift.expectedCash),
      totalExpensesSnapshot: toDecimalStr(shift.totalExpensesSnapshot),
      cashDifference: toDecimalStr(shift.cashDifference),
      declaredCardAmount: toDecimalStr(shift.declaredCardAmount),
      cardDifference: toDecimalStr(shift.cardDifference),
      declaredAppAmount: toDecimalStr(shift.declaredAppAmount),
      appDifference: toDecimalStr(shift.appDifference),
      totalDeclaredAmount: toDecimalStr(shift.totalDeclaredAmount),
      totalDifference: toDecimalStr(shift.totalDifference),
      discrepancyReason: shift.discrepancyReason,
      authorizedById: shift.authorizedById,
      authorizedBySnapshotName: shift.authorizedBySnapshotName,
      authorizedByRole: shift.authorizedByRole,
      denominationBreakdown: shift.denominationBreakdown,
      paymentBreakdown: shift.paymentBreakdown,
      totalPaymentCommission: toDecimalStr(shift.totalPaymentCommission),
      netSales: toDecimalStr(shift.netSales),
      status: shift.status,
      closeType: shift.closeType,
      notes: shift.notes,
      cashierId: shift.cashierId,
      cashRegisterSnapshotName: shift.cashRegisterSnapshotName,
      cashierSnapshotName: shift.cashierSnapshotName,
      createdAt: toDateObj(shift.createdAt).toISOString(),
      updatedAt: toDateObj(shift.updatedAt).toISOString(),
    };
  }

  serializeCorrelativo(correlativo: {
    id: string;
    documentType: 'FACTURA';
    resolutionNumber: string;
    prefix: string;
    startNumber: number;
    endNumber: number;
    currentNumber: number;
    issueDate: Date | string;
    expirationDate: Date | string;
    status: 'ACTIVO' | 'AGOTADO' | 'VENCIDO' | 'RESERVADO';
    createdAt: Date | string;
  }): CorrelativoSyncPayloadV1 {
    return {
      id: correlativo.id,
      documentType: correlativo.documentType,
      resolutionNumber: correlativo.resolutionNumber,
      prefix: correlativo.prefix,
      startNumber: correlativo.startNumber,
      endNumber: correlativo.endNumber,
      currentNumber: correlativo.currentNumber,
      issueDate: toDateObj(correlativo.issueDate).toISOString(),
      expirationDate: toDateObj(correlativo.expirationDate).toISOString(),
      status: correlativo.status,
      createdAt: toDateObj(correlativo.createdAt).toISOString(),
    };
  }

  async recordOrderById(
    tx: OutboxCapableClient | undefined,
    orderId: string,
    operation: SyncOperationType = 'UPSERT',
  ): Promise<void> {
    if (!this.canRecord(tx) || typeof tx.order?.findUnique !== 'function') {
      return;
    }

    const row = await tx.order.findUnique({
      where: { id: orderId },
      include: {
        items: {
          include: { extras: { orderBy: { id: 'asc' } } },
          orderBy: { id: 'asc' },
        },
        payments: { orderBy: { id: 'asc' } },
        linkedTables: { orderBy: { tableId: 'asc' } },
        shift: true,
        invoiceCorrelativo: true,
        customer: {
          select: {
            id: true,
            name: true,
            phone: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        cupon: { select: { code: true } },
        discount: { select: { syncId: true } },
        happyHour: { select: { syncId: true } },
      },
    });
    if (!row) return;

    const updatedAtDate = toDateObj(row.updatedAt);
    const timestampDate = toDateObj(row.timestamp);
    const paidAtDate = row.paidAt ? toDateObj(row.paidAt) : null;

    const payload: OrderSyncPayloadV1 = {
      id: row.id,
      subTotal: toDecimalStr(row.subTotal),
      discountAmount: toDecimalStr(row.discountAmount),
      taxAmount: toDecimalStr(row.taxAmount),
      total: toDecimalStr(row.total) ?? '0.00',
      status: row.status,
      timestamp: timestampDate.toISOString(),
      createdAt: toDateObj(row.createdAt).toISOString(),
      updatedAt: updatedAtDate.toISOString(),
      paidAt: paidAtDate ? paidAtDate.toISOString() : null,
      orderType: row.orderType,
      isSentToKitchen: row.isSentToKitchen,
      customerTendered: toDecimalStr(row.customerTendered),
      deliveryChange: toDecimalStr(row.deliveryChange),
      kitchenReadyAt: toIsoStr(row.kitchenReadyAt),
      deliveryStartedAt: toIsoStr(row.deliveryStartedAt),
      deliveredAt: toIsoStr(row.deliveredAt),
      deliverySlaAlertedAt: toIsoStr(row.deliverySlaAlertedAt),
      cashierId: row.cashierId,
      cashierSnapshotName: row.cashierSnapshotName,
      waiterId: row.waiterId,
      waiterSnapshotName: row.waiterSnapshotName,
      driverId: row.driverId,
      customerId: row.customerId,
      customerSnapshotName: row.customerSnapshotName,
      customerPhoneSnapshot: row.customerPhoneSnapshot,
      customerRucSnapshot: row.customerRucSnapshot,
      customerAddress: row.customerAddress,
      shiftId: row.shiftId,
      parentOrderId: row.parentOrderId,
      splitAccountName: row.splitAccountName,
      splitMode: row.splitMode,
      couponConsumptionRecorded: row.couponConsumptionRecorded,
      pendingCertificateSerials: row.pendingCertificateSerials,
      cuponCode: row.cupon?.code ?? null,
      discountSyncId: row.discount?.syncId ?? null,
      happyHourSyncId: row.happyHour?.syncId ?? null,
      invoiceCorrelativoId: row.invoiceCorrelativoId,
      invoiceDocumentType: row.invoiceDocumentType,
      invoiceResolutionNumber: row.invoiceResolutionNumber,
      invoicePrefix: row.invoicePrefix,
      invoiceIssuedNumber: row.invoiceIssuedNumber,
      invoiceNumber: row.invoiceNumber,
      invoiceIssuedAt: toIsoStr(row.invoiceIssuedAt),
      cancelReason: row.cancelReason,
      cancellationReasonId: row.cancellationReasonId,
      cancellationReasonLabel: row.cancellationReasonLabel,
      cancellationCategory: row.cancellationCategory,
      cancellationCountsAsWaste: row.cancellationCountsAsWaste,
      cancellationWasPrepared: row.cancellationWasPrepared,
      cancellationRequiresSupervisor: row.cancellationRequiresSupervisor,
      cancellationLossAmount: toDecimalStr(row.cancellationLossAmount),
      cancelledAt: toIsoStr(row.cancelledAt),
      cancelledById: row.cancelledById,
      linkedTableIds: (row.linkedTables ?? []).map((t) => t.tableId),
      items: (row.items ?? []).map((item) => ({
        syncId: item.syncId,
        productId: item.productId,
        name: item.name,
        price: toDecimalStr(item.price) ?? '0.00',
        size: item.size,
        quantity: item.quantity,
        note: item.note,
        kitchenModifiers: item.kitchenModifiers,
        giftQuantity: item.giftQuantity,
        giftReason: item.giftReason,
        splitTransferredFromParent: item.splitTransferredFromParent ?? null,
        isSentToKitchen: item.isSentToKitchen,
        sentAt: toIsoStr(item.sentAt),
        kitchenStatus: item.kitchenStatus,
        requiresPreparation: item.requiresPreparation,
        kitchenId: item.kitchenId,
        isCombo: item.isCombo,
        comboSelections: item.comboSelections,
        createdAt: toDateObj(item.createdAt).toISOString(),
        updatedAt: toDateObj(item.updatedAt).toISOString(),
        extras: (item.extras ?? []).map((extra) => ({
          syncId: extra.syncId,
          name: extra.name,
          price: toDecimalStr(extra.price) ?? '0.00',
        })),
      })),
      payments: (row.payments ?? []).map((payment) => ({
        syncId: payment.syncId,
        method: payment.method,
        amount: toDecimalStr(payment.amount) ?? '0.00',
        reference: payment.reference,
        methodConfigId: payment.methodConfigId,
        methodSnapshotName: payment.methodSnapshotName,
        methodType: payment.methodType,
        currency: payment.currency,
        originalAmount: toHighPrecisionStr(payment.originalAmount),
        exchangeRate: toHighPrecisionStr(payment.exchangeRate),
        commissionRate: toHighPrecisionStr(payment.commissionRate),
        commissionAmount: toDecimalStr(payment.commissionAmount),
        cashierId: payment.cashierId,
        cashierSnapshotName: payment.cashierSnapshotName,
        createdAt: toDateObj(payment.createdAt).toISOString(),
      })),
      shiftSnapshot: row.shift ? this.serializeShift(row.shift) : null,
      correlativoSnapshot: row.invoiceCorrelativo
        ? this.serializeCorrelativo(row.invoiceCorrelativo)
        : null,
      customerSnapshot: row.customer
        ? {
            id: row.customer.id,
            name: row.customer.name,
            phone: row.customer.phone,
            createdAt: toDateObj(row.customer.createdAt).toISOString(),
            updatedAt: toDateObj(row.customer.updatedAt).toISOString(),
          }
        : null,
    };

    const resolvedOp: SyncOperationType =
      operation !== 'UPSERT'
        ? operation
        : row.status === 'CANCELLED'
          ? 'CANCEL'
          : row.status === 'PAID'
            ? 'FINALIZE'
            : 'UPSERT';

    await this.enqueue(tx, {
      entityType: 'ORDER',
      entityId: row.id,
      operation: resolvedOp,
      entityVersionAt: updatedAtDate,
      businessDateRef: paidAtDate ?? timestampDate,
      payload,
    });
  }

  async recordOrderDeletion(
    tx: OutboxCapableClient | undefined,
    orderId: string,
    deletedAt = new Date(),
  ): Promise<void> {
    if (!this.canRecord(tx)) return;
    const payload: OrderDeleteSyncPayloadV1 = {
      id: orderId,
      deleted: true,
      deletedAt: deletedAt.toISOString(),
    };
    await this.enqueue(tx, {
      entityType: 'ORDER',
      entityId: orderId,
      operation: 'DELETE',
      entityVersionAt: deletedAt,
      businessDateRef: deletedAt,
      payload,
    });
  }

  async recordShiftById(
    tx: OutboxCapableClient | undefined,
    shiftId: string,
    operation: SyncOperationType = 'UPSERT',
  ): Promise<void> {
    if (!this.canRecord(tx) || typeof tx.shift?.findUnique !== 'function') {
      return;
    }
    const row = await tx.shift.findUnique({ where: { id: shiftId } });
    if (!row) return;

    const updatedAtDate = toDateObj(row.updatedAt);
    const refDate = row.endTime
      ? toDateObj(row.endTime)
      : toDateObj(row.startTime);

    await this.enqueue(tx, {
      entityType: 'SHIFT',
      entityId: row.id,
      operation: row.status === 'CLOSED' ? 'CLOSE' : operation,
      entityVersionAt: updatedAtDate,
      businessDateRef: refDate,
      payload: this.serializeShift(row),
    });
  }

  async recordCashExpenseById(
    tx: OutboxCapableClient | undefined,
    expenseId: string,
  ): Promise<void> {
    if (
      !this.canRecord(tx) ||
      typeof tx.cashExpense?.findUnique !== 'function'
    ) {
      return;
    }
    const row = await tx.cashExpense.findUnique({
      where: { id: expenseId },
      include: { shift: true },
    });
    if (!row) return;

    const updatedAtDate = toDateObj(row.updatedAt);
    const createdAtDate = toDateObj(row.createdAt);

    const payload: CashExpenseSyncPayloadV1 = {
      id: row.id,
      shiftId: row.shiftId,
      amount: toDecimalStr(row.amount) ?? '0.00',
      category: row.category,
      reason: row.reason,
      voucherNumber: row.voucherNumber,
      notes: row.notes,
      cashierId: row.cashierId,
      cashierSnapshotName: row.cashierSnapshotName,
      createdAt: createdAtDate.toISOString(),
      updatedAt: updatedAtDate.toISOString(),
      shiftSnapshot: row.shift ? this.serializeShift(row.shift) : null,
    };

    await this.enqueue(tx, {
      entityType: 'CASH_EXPENSE',
      entityId: row.id,
      operation: 'UPSERT',
      entityVersionAt: updatedAtDate,
      businessDateRef: createdAtDate,
      payload,
    });
  }

  async recordCorrelativoById(
    tx: OutboxCapableClient | undefined,
    correlativoId: string,
    versionAt = new Date(),
    operation: 'UPSERT' | 'DELETE' = 'UPSERT',
  ): Promise<void> {
    if (
      !this.canRecord(tx) ||
      typeof tx.correlativo?.findUnique !== 'function'
    ) {
      return;
    }
    const row = await tx.correlativo.findUnique({
      where: { id: correlativoId },
    });
    if (!row) return;

    await this.enqueue(tx, {
      entityType: 'CORRELATIVO',
      entityId: row.id,
      operation,
      entityVersionAt: versionAt,
      businessDateRef: versionAt,
      payload: this.serializeCorrelativo(row),
    });
  }

  async recordKitchenById(
    tx: OutboxCapableClient | undefined,
    kitchenId: string,
  ): Promise<void> {
    if (
      !this.canRecord(tx, true) ||
      typeof tx.kitchen?.findUnique !== 'function'
    ) {
      return;
    }
    const row = await tx.kitchen.findUnique({ where: { id: kitchenId } });
    if (!row) return;
    const updatedAt = toDateObj(row.updatedAt);
    const payload: KitchenSyncPayloadV1 = {
      id: row.id,
      name: row.name,
      isActive: row.isActive,
      createdAt: toDateObj(row.createdAt).toISOString(),
      updatedAt: updatedAt.toISOString(),
    };
    await this.enqueue(tx, {
      entityType: 'KITCHEN',
      entityId: row.id,
      operation: 'UPSERT',
      entityVersionAt: updatedAt,
      businessDateRef: updatedAt,
      payload,
    });
  }

  async recordKitchenDeletion(
    tx: OutboxCapableClient | undefined,
    kitchenId: string,
    deletedAt = new Date(),
  ): Promise<void> {
    if (!this.canRecord(tx, true)) return;
    await this.enqueue(tx, {
      entityType: 'KITCHEN',
      entityId: kitchenId,
      operation: 'DELETE',
      entityVersionAt: deletedAt,
      businessDateRef: deletedAt,
      payload: {
        id: kitchenId,
        deleted: true,
        name: '',
        isActive: false,
        createdAt: deletedAt.toISOString(),
        updatedAt: deletedAt.toISOString(),
      } satisfies KitchenSyncPayloadV1,
    });
  }

  async recordCategoryById(
    tx: OutboxCapableClient | undefined,
    categoryId: string,
  ): Promise<void> {
    if (
      !this.canRecord(tx, true) ||
      typeof tx.category?.findUnique !== 'function'
    ) {
      return;
    }
    const row = await tx.category.findUnique({
      where: { id: categoryId },
      include: {
        extras: {
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          include: { prices: { orderBy: { size: 'asc' } } },
        },
      },
    });
    if (!row) return;
    const updatedAt = toDateObj(row.updatedAt);
    const payload: CategorySyncPayloadV1 = {
      id: row.id,
      label: row.label,
      icon: row.icon,
      kitchenId: row.kitchenId,
      requiresPreparation: row.requiresPreparation,
      createdAt: toDateObj(row.createdAt).toISOString(),
      updatedAt: updatedAt.toISOString(),
      deletedAt: toIsoStr(row.deletedAt),
      extras: (row.extras ?? []).map((extra) => ({
        id: extra.id,
        name: extra.name,
        isActive: extra.isActive,
        sortOrder: extra.sortOrder,
        createdAt: toDateObj(extra.createdAt).toISOString(),
        updatedAt: toDateObj(extra.updatedAt).toISOString(),
        prices: (extra.prices ?? []).map((p) => ({
          id: p.id,
          size: p.size,
          price: toDecimalStr(p.price) ?? '0.00',
        })),
      })),
    };
    await this.enqueue(tx, {
      entityType: 'CATEGORY',
      entityId: row.id,
      operation: 'UPSERT',
      entityVersionAt: updatedAt,
      businessDateRef: updatedAt,
      payload,
    });
  }

  async recordProductById(
    tx: OutboxCapableClient | undefined,
    productId: string,
  ): Promise<void> {
    if (
      !this.canRecord(tx, true) ||
      typeof tx.product?.findUnique !== 'function'
    ) {
      return;
    }
    const row = await tx.product.findUnique({
      where: { id: productId },
      include: {
        prices: { orderBy: { size: 'asc' } },
        comboGroups: {
          include: { options: true },
        },
      },
    });
    if (!row) return;
    const updatedAt = toDateObj(row.updatedAt);
    const payload: ProductSyncPayloadV1 = {
      id: row.id,
      categoryId: row.categoryId,
      name: row.name,
      description: row.description,
      hasMultipleSizes: row.hasMultipleSizes,
      isCombo: row.isCombo,
      comboPrice: toDecimalStr(row.comboPrice),
      isActive: row.isActive,
      createdAt: toDateObj(row.createdAt).toISOString(),
      updatedAt: updatedAt.toISOString(),
      deletedAt: toIsoStr(row.deletedAt),
      prices: (row.prices ?? []).map((p) => ({
        id: p.id,
        size: p.size,
        price: toDecimalStr(p.price) ?? '0.00',
      })),
      comboGroups: (row.comboGroups ?? []).map((g) => ({
        id: g.id,
        name: g.name,
        requiredCount: g.requiredCount,
        createdAt: toDateObj(g.createdAt).toISOString(),
        updatedAt: toDateObj(g.updatedAt).toISOString(),
        options: (g.options ?? []).map((o) => ({
          id: o.id,
          itemProductId: o.itemProductId,
          size: o.size,
          extraPrice: toDecimalStr(o.extraPrice) ?? '0.00',
          createdAt: toDateObj(o.createdAt).toISOString(),
          updatedAt: toDateObj(o.updatedAt).toISOString(),
        })),
      })),
    };
    await this.enqueue(tx, {
      entityType: 'PRODUCT',
      entityId: row.id,
      operation: 'UPSERT',
      entityVersionAt: updatedAt,
      businessDateRef: updatedAt,
      payload,
    });
  }

  async recordMesaById(
    tx: OutboxCapableClient | undefined,
    mesaId: string,
  ): Promise<void> {
    if (!this.canRecord(tx) || typeof tx.mesa?.findUnique !== 'function') {
      return;
    }
    const row = await tx.mesa.findUnique({ where: { id: mesaId } });
    if (!row) return;
    const updatedAt = toDateObj(row.updatedAt);
    const payload: MesaSyncPayloadV1 = {
      id: row.id,
      floor: row.floor,
      number: row.number,
      estado: row.estado,
      isActive: row.isActive,
      reservationName: row.reservationName,
      reservationAmount: toDecimalStr(row.reservationAmount),
      reservationTime: toIsoStr(row.reservationTime),
      expirationTime: toIsoStr(row.expirationTime),
      createdAt: toDateObj(row.createdAt).toISOString(),
      updatedAt: updatedAt.toISOString(),
    };
    await this.enqueue(tx, {
      entityType: 'MESA',
      entityId: row.id,
      operation: 'UPSERT',
      entityVersionAt: updatedAt,
      businessDateRef: updatedAt,
      payload,
    });
  }

  async recordMesaDeletion(
    tx: OutboxCapableClient | undefined,
    mesaId: string,
    deletedAt = new Date(),
  ): Promise<void> {
    if (!this.canRecord(tx)) return;
    await this.enqueue(tx, {
      entityType: 'MESA',
      entityId: mesaId,
      operation: 'DELETE',
      entityVersionAt: deletedAt,
      businessDateRef: deletedAt,
      payload: {
        id: mesaId,
        deleted: true,
        floor: 0,
        number: 0,
        estado: 'DISPONIBLE',
        isActive: false,
        reservationName: null,
        reservationAmount: null,
        reservationTime: null,
        expirationTime: null,
        createdAt: deletedAt.toISOString(),
        updatedAt: deletedAt.toISOString(),
      } satisfies MesaSyncPayloadV1,
    });
  }

  async recordAppConfigById(
    tx: OutboxCapableClient | undefined,
    configId: string,
  ): Promise<void> {
    if (
      NON_REPLICATED_APP_CONFIG_IDS.has(configId) ||
      !this.canRecord(tx, configId === 'packaging_sizes') ||
      typeof tx.appConfig?.findUnique !== 'function'
    ) {
      return;
    }
    const row = await tx.appConfig.findUnique({ where: { id: configId } });
    if (!row) return;
    const updatedAt = toDateObj(row.updatedAt);
    const payload: AppConfigSyncPayloadV1 = {
      id: row.id,
      data: row.data,
      createdAt: toDateObj(row.createdAt).toISOString(),
      updatedAt: updatedAt.toISOString(),
    };
    await this.enqueue(tx, {
      entityType: 'APP_CONFIG',
      entityId: row.id,
      operation: 'UPSERT',
      entityVersionAt: updatedAt,
      businessDateRef: updatedAt,
      payload,
    });
  }

  async recordDiscountPromotionById(
    tx: OutboxCapableClient | undefined,
    discountId: number,
  ): Promise<void> {
    if (
      !this.canRecord(tx) ||
      typeof tx.discountPromotion?.findUnique !== 'function'
    ) {
      return;
    }
    const row = await tx.discountPromotion.findUnique({
      where: { id: discountId },
      include: { products: true, categories: true },
    });
    if (!row) return;
    const updatedAt = toDateObj(row.updatedAt);
    const payload: PromotionSyncPayloadV1 = {
      kind: 'DISCOUNT',
      syncKey: row.syncId,
      name: row.name,
      status: row.status,
      discountType: row.discountType,
      discountValue: toHighPrecisionStr(row.discountValue),
      productIds: (row.products ?? []).map((p) => p.productId),
      categoryIds: (row.categories ?? []).map((c) => c.categoryId),
      createdAt: toDateObj(row.createdAt).toISOString(),
      updatedAt: updatedAt.toISOString(),
      deletedAt: toIsoStr(row.deletedAt),
    };
    await this.enqueue(tx, {
      entityType: 'PROMOTION',
      entityId: `DISCOUNT:${row.syncId}`,
      operation: 'UPSERT',
      entityVersionAt: updatedAt,
      businessDateRef: updatedAt,
      payload,
    });
  }

  async recordHappyHourPromotionById(
    tx: OutboxCapableClient | undefined,
    happyHourId: number,
  ): Promise<void> {
    if (
      !this.canRecord(tx) ||
      typeof tx.happyHourPromotion?.findUnique !== 'function'
    ) {
      return;
    }
    const row = await tx.happyHourPromotion.findUnique({
      where: { id: happyHourId },
      include: { products: true, categories: true },
    });
    if (!row) return;
    const updatedAt = toDateObj(row.updatedAt);
    const payload: PromotionSyncPayloadV1 = {
      kind: 'HAPPY_HOUR',
      syncKey: row.syncId,
      name: row.name,
      status: row.status,
      promotionType: row.promotionType,
      promotionValue: toHighPrecisionStr(row.promotionValue),
      appliesTo: row.appliesTo,
      startMinutes: row.startMinutes,
      endMinutes: row.endMinutes,
      daysOfWeek: row.daysOfWeek,
      productIds: (row.products ?? []).map((p) => p.productId),
      categoryIds: (row.categories ?? []).map((c) => c.categoryId),
      createdAt: toDateObj(row.createdAt).toISOString(),
      updatedAt: updatedAt.toISOString(),
      deletedAt: toIsoStr(row.deletedAt),
    };
    await this.enqueue(tx, {
      entityType: 'PROMOTION',
      entityId: `HAPPY_HOUR:${row.syncId}`,
      operation: 'UPSERT',
      entityVersionAt: updatedAt,
      businessDateRef: updatedAt,
      payload,
    });
  }

  async recordCouponById(
    tx: OutboxCapableClient | undefined,
    couponId: number,
  ): Promise<void> {
    if (!this.canRecord(tx) || typeof tx.cupon?.findUnique !== 'function') {
      return;
    }
    const row = await tx.cupon.findUnique({ where: { id: couponId } });
    if (!row) return;
    const updatedAt = toDateObj(row.updatedAt);
    const payload: PromotionSyncPayloadV1 = {
      kind: 'COUPON',
      syncKey: row.code,
      code: row.code,
      discountType: row.discountType,
      discountValue: toHighPrecisionStr(row.discountValue),
      maxUses: row.maxUses,
      currentUses: row.currentUses,
      manualStatus: row.manualStatus,
      expiresDate: toIsoStr(row.expiresDate),
      createdAt: toDateObj(row.createdAt).toISOString(),
      updatedAt: updatedAt.toISOString(),
      deletedAt: toIsoStr(row.deletedAt),
    };
    await this.enqueue(tx, {
      entityType: 'PROMOTION',
      entityId: `COUPON:${row.code}`,
      operation: 'UPSERT',
      entityVersionAt: updatedAt,
      businessDateRef: updatedAt,
      payload,
    });
  }

  async recordCertificateById(
    tx: OutboxCapableClient | undefined,
    certificateId: number,
  ): Promise<void> {
    if (
      !this.canRecord(tx) ||
      typeof tx.certificado?.findUnique !== 'function'
    ) {
      return;
    }
    const row = await tx.certificado.findUnique({
      where: { id: certificateId },
      include: { items: true },
    });
    if (!row) return;
    const updatedAt = toDateObj(row.updatedAt);
    const payload: PromotionSyncPayloadV1 = {
      kind: 'CERTIFICATE',
      syncKey: row.serial,
      serial: row.serial,
      origin: row.origin,
      description: row.description,
      certificateStatus: row.status,
      amount: toDecimalStr(row.amount),
      issueDate: toDateObj(row.issueDate).toISOString(),
      redeemedAt: toIsoStr(row.redeemedAt),
      redeemedOrderId: row.redeemedOrderId,
      certificateItems: (row.items ?? []).map((it) => ({
        productId: it.productId,
        quantity: it.quantity,
      })),
      createdAt: toDateObj(row.createdAt).toISOString(),
      updatedAt: updatedAt.toISOString(),
      deletedAt: toIsoStr(row.deletedAt),
    };
    await this.enqueue(tx, {
      entityType: 'PROMOTION',
      entityId: `CERTIFICATE:${row.serial}`,
      operation: 'UPSERT',
      entityVersionAt: updatedAt,
      businessDateRef: updatedAt,
      payload,
    });
  }

  // La versión es la hora del cambio: teléfonos y direcciones no modifican Customer.updatedAt.
  async recordCustomerById(
    tx: OutboxCapableClient | undefined,
    customerId: string,
  ): Promise<void> {
    if (!this.canRecord(tx) || typeof tx.customer?.findUnique !== 'function') {
      return;
    }
    const row = await tx.customer.findUnique({
      where: { id: customerId },
      include: { phones: true, addresses: true },
    });
    if (!row) return;
    const changedAt = new Date();
    const contact = (item: {
      id: string;
      isDefault: boolean;
      lastUsed: Date;
      createdAt: Date;
    }) => ({
      id: item.id,
      isDefault: item.isDefault,
      lastUsed: item.lastUsed.toISOString(),
      createdAt: item.createdAt.toISOString(),
    });
    const payload: CustomerSyncPayloadV1 = {
      id: row.id,
      name: row.name,
      phone: row.phone,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      phones: row.phones.map((p) => ({ ...contact(p), phone: p.phone })),
      addresses: row.addresses.map((a) => ({
        ...contact(a),
        address: a.address,
      })),
    };
    await this.enqueue(tx, {
      entityType: 'CUSTOMER',
      entityId: row.id,
      operation: 'UPSERT',
      entityVersionAt: changedAt,
      businessDateRef: changedAt,
      payload,
    });
  }

  async recordCustomerDeletion(
    tx: OutboxCapableClient | undefined,
    customerId: string,
  ): Promise<void> {
    if (!this.canRecord(tx)) return;
    const deletedAt = new Date();
    await this.enqueue(tx, {
      entityType: 'CUSTOMER',
      entityId: customerId,
      operation: 'DELETE',
      entityVersionAt: deletedAt,
      businessDateRef: deletedAt,
      payload: { id: customerId, deleted: true },
    });
  }

  // La versión es la hora del cambio: días extra, zonas y cocinas no modifican User.updatedAt.
  async recordUserById(
    tx: OutboxCapableClient | undefined,
    userId: string,
  ): Promise<void> {
    if (
      !this.canRecordAccounts(tx) ||
      typeof tx.user?.findUnique !== 'function'
    ) {
      return;
    }
    const row = await tx.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        isActive: true,
        themePreference: true,
        workDays: true,
        createdAt: true,
        accessRole: { select: { code: true } },
        extraDays: { select: { date: true, notes: true } },
        waiterZoneAssignments: { select: { day: true, floor: true } },
        kitchenAssignments: { select: { kitchenId: true, dayOfWeek: true } },
      },
    });
    if (!row) return;
    const changedAt = new Date();
    const payload: UserSyncPayloadV1 = {
      id: row.id,
      username: row.username,
      email: row.email,
      firstName: row.firstName,
      lastName: row.lastName,
      role: row.role,
      accessRoleCode: row.accessRole?.code ?? null,
      isActive: row.isActive,
      themePreference: row.themePreference,
      workDays: row.workDays,
      createdAt: row.createdAt.toISOString(),
      extraDays: row.extraDays.map((extra) => ({
        date: extra.date.toISOString(),
        notes: extra.notes,
      })),
      waiterZones: row.waiterZoneAssignments,
      kitchenAssignments: row.kitchenAssignments,
    };
    await this.enqueue(tx, {
      entityType: 'USER',
      entityId: row.id,
      operation: 'UPSERT',
      entityVersionAt: changedAt,
      businessDateRef: changedAt,
      payload,
    });
  }

  async recordUserDeletion(
    tx: OutboxCapableClient | undefined,
    userId: string,
  ): Promise<void> {
    if (!this.canRecordAccounts(tx)) return;
    const deletedAt = new Date();
    await this.enqueue(tx, {
      entityType: 'USER',
      entityId: userId,
      operation: 'DELETE',
      entityVersionAt: deletedAt,
      businessDateRef: deletedAt,
      payload: { id: userId, deleted: true },
    });
  }

  async recordAccessRoleById(
    tx: OutboxCapableClient | undefined,
    accessRoleId: string,
  ): Promise<void> {
    if (
      !this.canRecordAccounts(tx) ||
      typeof tx.accessRole?.findUnique !== 'function'
    ) {
      return;
    }
    const row = await tx.accessRole.findUnique({
      where: { id: accessRoleId },
      include: {
        permissions: { select: { permission: { select: { code: true } } } },
      },
    });
    if (!row) return;
    const changedAt = new Date();
    const payload: AccessRoleSyncPayloadV1 = {
      code: row.code,
      name: row.name,
      description: row.description,
      baseRole: row.baseRole,
      isSystem: row.isSystem,
      isActive: row.isActive,
      permissionCodes: row.permissions.map((entry) => entry.permission.code),
    };
    await this.enqueue(tx, {
      entityType: 'ACCESS_ROLE',
      entityId: row.code,
      operation: 'UPSERT',
      entityVersionAt: changedAt,
      businessDateRef: changedAt,
      payload,
    });
  }

  async recordAccessRoleDeletion(
    tx: OutboxCapableClient | undefined,
    code: string,
  ): Promise<void> {
    if (!this.canRecordAccounts(tx)) return;
    const deletedAt = new Date();
    await this.enqueue(tx, {
      entityType: 'ACCESS_ROLE',
      entityId: code,
      operation: 'DELETE',
      entityVersionAt: deletedAt,
      businessDateRef: deletedAt,
      payload: { code, deleted: true },
    });
  }
}
