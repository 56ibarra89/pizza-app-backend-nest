import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  CashExpense,
  LogLevel,
  MesaEstado,
  OrderStatus,
  PaymentMethod,
  Prisma,
  ShiftCloseType,
  ShiftStatus,
  UserRole,
} from '@prisma/client';
import { CashExpenseCategoryDto } from '../../cash-expenses/dto/cash-expense-category.dto';
import { PrismaService } from '../../prisma/prisma.service';
import type {
  CashDenominationCount,
  ShiftCashByCurrency,
  ShiftClosePreview,
  ShiftEntity,
  ShiftUsdCash,
} from '../entities/shift.entity';
import type {
  IShiftsRepository,
  ShiftStatusSummary,
} from '../interfaces/shifts.repository';
import {
  USERS_REPOSITORY,
  type IUsersRepository,
} from '../../users/interfaces/users.repository';
import { toDbRole } from '../../users/mappers/user-role.mapper';
import { reconcileShiftCash } from '../validators/shift-cash-count';
import { SyncOutboxWriterService } from '../../sync/services/sync-outbox-writer.service';

type ShiftWithExpenses = Prisma.ShiftGetPayload<{
  include: { expenses: true };
}>;

const FINAL_ORDER_STATUSES = [OrderStatus.PAID, OrderStatus.CANCELLED];
const DEFAULT_DISCREPANCY_THRESHOLD = 0;

@Injectable()
export class PrismaShiftsRepository implements IShiftsRepository {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(USERS_REPOSITORY)
    private readonly usersRepository: IUsersRepository,
    @Optional()
    private readonly syncOutbox?: SyncOutboxWriterService,
  ) {}

  async findActive(): Promise<ShiftEntity | null> {
    const row = await this.prisma.shift.findFirst({
      where: { status: ShiftStatus.OPEN },
      include: { expenses: { orderBy: { createdAt: 'desc' } } },
      orderBy: { startTime: 'desc' },
    });
    return row ? this.mapWithLiveSales(row) : null;
  }

  async findActiveSummary(): Promise<ShiftStatusSummary | null> {
    return this.prisma.shift.findFirst({
      where: { status: ShiftStatus.OPEN },
      orderBy: { startTime: 'desc' },
      select: { id: true, status: true },
    });
  }

  async findActiveForCashier(params: {
    cashierId: string;
    cashierSnapshotName: string;
  }): Promise<ShiftEntity | null> {
    const row = await this.prisma.shift.findFirst({
      where: {
        status: ShiftStatus.OPEN,
        OR: [
          { cashierId: params.cashierId },
          {
            cashierId: null,
            cashierSnapshotName: params.cashierSnapshotName,
          },
        ],
      },
      include: { expenses: { orderBy: { createdAt: 'desc' } } },
      orderBy: { startTime: 'desc' },
    });
    return row ? this.mapWithLiveSales(row) : null;
  }

  async findById(id: string): Promise<ShiftEntity | null> {
    const row = await this.prisma.shift.findUnique({
      where: { id },
      include: { expenses: { orderBy: { createdAt: 'desc' } } },
    });
    if (!row) return null;
    return this.mapWithLiveSales(row);
  }

  async findSummaryById(id: string): Promise<ShiftStatusSummary | null> {
    return this.prisma.shift.findUnique({
      where: { id },
      select: { id: true, status: true },
    });
  }

  async getClosePreview(params: {
    id: string;
    closeType?: 'HANDOVER' | 'END_OF_DAY';
  }): Promise<ShiftClosePreview> {
    return this.prisma.$transaction(
      async (tx) => {
        const shift = await tx.shift.findUnique({
          where: { id: params.id },
          include: { expenses: true },
        });
        if (!shift) throw new NotFoundException('Turno no encontrado');
        return this.buildClosePreview(tx, shift, params.closeType);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async list(params: {
    limit: number;
    status?: ShiftStatus;
    from?: Date;
    to?: Date;
  }): Promise<ShiftEntity[]> {
    const rows = await this.prisma.shift.findMany({
      take: params.limit,
      include: { expenses: { orderBy: { createdAt: 'desc' } } },
      orderBy: { startTime: 'desc' },
      where: {
        status: params.status,
        startTime: { gte: params.from, lte: params.to },
      },
    });

    const openShiftIds = rows
      .filter((row) => row.status === ShiftStatus.OPEN)
      .map((row) => row.id);
    const liveSalesByShiftId =
      openShiftIds.length > 0
        ? await this.getLiveSalesByShiftIds(openShiftIds)
        : new Map<
            string,
            ReturnType<PrismaShiftsRepository['summarizeSales']>
          >();

    return rows.map((row) => {
      const liveSales = liveSalesByShiftId.get(row.id);
      return liveSales ? this.applyLiveSales(row, liveSales) : this.map(row);
    });
  }

  async open(params: {
    cashierId?: string;
    cashierSnapshotName: string;
    cashRegisterSnapshotName?: string;
    openingAmount: number;
    notes?: string;
    startTime: Date;
  }): Promise<ShiftEntity> {
    try {
      const createData = {
        cashierId: params.cashierId,
        cashierSnapshotName: params.cashierSnapshotName,
        cashRegisterSnapshotName: params.cashRegisterSnapshotName,
        startTime: params.startTime,
        openingAmount: params.openingAmount,
        status: ShiftStatus.OPEN,
        notes: params.notes,
        cashSales: 0,
        cardSales: 0,
        appSales: 0,
        totalSales: 0,
      };
      const created = this.syncOutbox?.isTransactionalOutboxActive(this.prisma)
        ? await this.prisma.$transaction(async (tx) => {
            const row = await tx.shift.create({
              data: createData,
              include: { expenses: true },
            });
            await this.syncOutbox?.recordShiftById(tx, row.id, 'UPSERT');
            return row;
          })
        : await this.prisma.shift.create({
            data: createData,
            include: { expenses: true },
          });
      return this.map(created);
    } catch (error: unknown) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'P2002'
      ) {
        throw new BadRequestException(
          'Ya existe un turno de caja abierto en el sistema.',
        );
      }
      throw error;
    }
  }

  async close(params: {
    id: string;
    endTime: Date;
    closingAmount: number;
    countedUsd?: number;
    declaredCardAmount?: number;
    declaredAppAmount?: number;
    notes?: string;
    discrepancyReason?: string;
    authorizationPin?: string;
    denominationBreakdown?: CashDenominationCount[];
    usdDenominationBreakdown?: CashDenominationCount[];
    closeType?: 'HANDOVER' | 'END_OF_DAY';
    actor: { id: string; username: string; role: string };
  }): Promise<ShiftEntity> {
    return this.prisma.$transaction(
      async (tx) => {
        if (typeof tx.$queryRaw === 'function') {
          await tx.$queryRaw`
            SELECT id, status
            FROM "Shift"
            WHERE id = ${params.id}
            FOR UPDATE
          `;
        }
        const existing = await tx.shift.findUnique({
          where: { id: params.id },
          include: { expenses: true },
        });
        if (!existing) throw new NotFoundException('Turno no encontrado');
        if (existing.status === ShiftStatus.CLOSED) {
          throw new BadRequestException('El turno ya está cerrado');
        }

        const preview = await this.buildClosePreview(
          tx,
          existing,
          params.closeType,
        );
        if (!preview.canClose) {
          throw new ConflictException({
            code: 'SHIFT_HAS_PENDING_OPERATIONS',
            message:
              'No se puede realizar el cierre final del día mientras existan órdenes pendientes o mesas ocupadas sin cobrar.',
            blockingOrders: preview.blockingOrders,
            blockingTables: preview.blockingTables,
          });
        }

        this.assertDenominationTotal(
          params.closingAmount,
          params.denominationBreakdown,
        );
        if (params.usdDenominationBreakdown) {
          if (params.countedUsd === undefined) {
            throw new BadRequestException(
              'Indica el total contado en dólares para validar sus denominaciones.',
            );
          }
          this.assertDenominationTotal(
            params.countedUsd,
            params.usdDenominationBreakdown,
          );
        }

        const {
          closingCash,
          cashByCurrency,
          cashDifference,
          hasCashDifference,
        } = reconcileShiftCash(
          preview.expectedCash,
          preview.cashUsd,
          params.closingAmount,
          params.countedUsd,
        );
        const declaredCard = new Prisma.Decimal(params.declaredCardAmount ?? 0);
        const declaredApp = new Prisma.Decimal(params.declaredAppAmount ?? 0);

        const expectedCash = new Prisma.Decimal(preview.expectedCash);
        const expectedCard = new Prisma.Decimal(preview.sales.card);
        const expectedApp = new Prisma.Decimal(preview.sales.app);

        const cardDifference = declaredCard.sub(expectedCard);
        const appDifference = declaredApp.sub(expectedApp);

        const totalDeclaredAmount = closingCash
          .add(declaredCard)
          .add(declaredApp);
        const totalDifference = cashDifference
          .add(cardDifference)
          .add(appDifference);

        const requiresAuthorization =
          hasCashDifference ||
          cardDifference.abs().greaterThan(DEFAULT_DISCREPANCY_THRESHOLD) ||
          appDifference.abs().greaterThan(DEFAULT_DISCREPANCY_THRESHOLD);
        let authorizer:
          | { id: string; username: string; role: UserRole }
          | undefined;

        if (requiresAuthorization) {
          const reason = params.discrepancyReason?.trim();
          const reasons: string[] = [];
          if (cashByCurrency && hasCashDifference) {
            const differenceNio = new Prisma.Decimal(
              cashByCurrency.countedNio,
            ).sub(cashByCurrency.expectedNio);
            const differenceUsd = new Prisma.Decimal(
              cashByCurrency.countedUsd,
            ).sub(cashByCurrency.expectedUsd);
            if (!differenceNio.isZero())
              reasons.push(`Efectivo C$: ${differenceNio.toFixed(2)}`);
            if (!differenceUsd.isZero())
              reasons.push(`Efectivo US$: ${differenceUsd.toFixed(2)}`);
          } else if (!cashDifference.isZero()) {
            reasons.push(
              `Efectivo: ${cashDifference.greaterThan(0) ? '+' : ''}C$ ${cashDifference.toFixed(2)}`,
            );
          }
          if (!cardDifference.isZero()) {
            reasons.push(
              `Tarjeta: ${cardDifference.greaterThan(0) ? '+' : ''}C$ ${cardDifference.toFixed(2)}`,
            );
          }
          if (!appDifference.isZero()) {
            reasons.push(
              `App: ${appDifference.greaterThan(0) ? '+' : ''}C$ ${appDifference.toFixed(2)}`,
            );
          }

          const authorizationError = `El turno presenta un descuadre (${reasons.join(
            ', ',
          )}) y requiere autorización con PIN y justificación.`;
          if (!reason || reason.length < 5 || !params.authorizationPin) {
            throw new BadRequestException(authorizationError);
          }

          const user = await this.usersRepository.findByPin(
            params.authorizationPin,
            {
              requiredPermissions: ['cash.close.authorize'],
              attemptScope: 'shift-authorization',
            },
          );
          if (!user) {
            throw new BadRequestException(authorizationError);
          }
          authorizer = {
            id: user.id,
            username: user.username,
            role: toDbRole(user.role),
          };
        }

        const updated = await tx.shift.update({
          where: { id: existing.id },
          data: {
            endTime: params.endTime,
            closingAmount: closingCash,
            cashSales: preview.sales.cash,
            cardSales: preview.sales.card,
            appSales: preview.sales.app,
            totalSales: preview.sales.total,
            expectedCash,
            totalExpensesSnapshot: preview.totalExpenses,
            cashDifference,
            declaredCardAmount: declaredCard,
            cardDifference,
            declaredAppAmount: declaredApp,
            appDifference,
            totalDeclaredAmount,
            totalDifference,
            discrepancyReason: requiresAuthorization
              ? params.discrepancyReason?.trim()
              : null,
            authorizedById: authorizer?.id,
            authorizedBySnapshotName: authorizer?.username,
            authorizedByRole: authorizer?.role,
            denominationBreakdown: cashByCurrency
              ? {
                  nio: params.denominationBreakdown ?? [],
                  usd: params.usdDenominationBreakdown ?? [],
                  cashByCurrency,
                }
              : (params.denominationBreakdown ?? Prisma.JsonNull),
            paymentBreakdown: preview.sales.breakdown,
            totalPaymentCommission: preview.sales.totalCommission,
            netSales: preview.sales.net,
            status: ShiftStatus.CLOSED,
            closeType:
              params.closeType === 'END_OF_DAY'
                ? ShiftCloseType.END_OF_DAY
                : ShiftCloseType.HANDOVER,
            notes: params.notes ?? existing.notes,
          },
          include: { expenses: { orderBy: { createdAt: 'desc' } } },
        });

        const isEndOfDay = params.closeType === 'END_OF_DAY';
        const action = requiresAuthorization
          ? isEndOfDay
            ? 'SHIFT_CLOSED_END_OF_DAY_WITH_DISCREPANCY'
            : 'SHIFT_CLOSED_HANDOVER_WITH_DISCREPANCY'
          : isEndOfDay
            ? 'SHIFT_CLOSED_END_OF_DAY'
            : 'SHIFT_CLOSED_HANDOVER';

        await tx.systemLog.create({
          data: {
            userId: params.actor.id,
            user: params.actor.username,
            role: params.actor.role,
            action,
            level: requiresAuthorization ? LogLevel.WARN : LogLevel.INFO,
            details: JSON.stringify({
              closeType: params.closeType ?? 'HANDOVER',
              closeTypeLabel: isEndOfDay ? 'CIERRE_FINAL_DIA' : 'RELEVO_TURNO',
              shiftId: existing.id,
              cashier: existing.cashierSnapshotName,
              openingAmount: existing.openingAmount.toNumber(),
              cashSales: preview.sales.cash,
              cardSales: preview.sales.card,
              appSales: preview.sales.app,
              paymentBreakdown: preview.sales.breakdown,
              paymentCommission: preview.sales.totalCommission,
              netSales: preview.sales.net,
              totalExpenses: preview.totalExpenses,
              expectedCash: preview.expectedCash,
              countedCash: closingCash.toNumber(),
              cashByCurrency,
              declaredCard: declaredCard.toNumber(),
              declaredApp: declaredApp.toNumber(),
              cashDifference: cashDifference.toNumber(),
              cardDifference: cardDifference.toNumber(),
              appDifference: appDifference.toNumber(),
              totalDeclaredAmount: totalDeclaredAmount.toNumber(),
              totalDifference: totalDifference.toNumber(),
              discrepancyThreshold: DEFAULT_DISCREPANCY_THRESHOLD,
              discrepancyReason: requiresAuthorization
                ? params.discrepancyReason?.trim()
                : null,
              authorizedById: authorizer?.id ?? null,
              authorizedBy: authorizer?.username ?? null,
              authorizedByRole: authorizer?.role ?? null,
            }),
          },
        });
        await this.syncOutbox?.recordShiftById(tx, updated.id, 'CLOSE');
        return this.map(updated);
      },
      // El bloqueo del turno espera a las ventas, anulaciones y gastos en curso.
      // Con una instantánea fija (Serializable), las sumas posteriores no verían
      // lo que esas operaciones acaban de confirmar.
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  private async buildClosePreview(
    tx: Prisma.TransactionClient,
    shift: ShiftWithExpenses,
    closeType: 'HANDOVER' | 'END_OF_DAY' = 'HANDOVER',
  ): Promise<ShiftClosePreview> {
    // Las órdenes y mesas que bloquean el cierre solo se consultan para
    // un cierre final; la lectura habitual del turno usa getLiveSales.
    const shouldCheckBlockingOperations = closeType === 'END_OF_DAY';
    const [sales, pendingOrders] = await Promise.all([
      this.getLiveSales(tx, shift.id),
      shouldCheckBlockingOperations
        ? tx.order.findMany({
            where: {
              status: { notIn: FINAL_ORDER_STATUSES },
            },
            select: {
              id: true,
              invoiceNumber: true,
              status: true,
              linkedTables: {
                select: {
                  mesa: {
                    select: {
                      id: true,
                      floor: true,
                      number: true,
                      estado: true,
                    },
                  },
                },
              },
            },
            orderBy: { timestamp: 'asc' },
          })
        : Promise.resolve([]),
    ]);

    const totalExpenses = shift.expenses.reduce(
      (sum, expense) => sum.add(expense.amount),
      new Prisma.Decimal(0),
    );
    const expectedCash = shift.openingAmount.add(sales.cash).sub(totalExpenses);
    const cashUsd = sales.cashUsdNio.greaterThan(0)
      ? await this.getUsdCash(tx, shift.id, sales.cashUsdNio)
      : undefined;
    const occupiedTables = new Map<
      string,
      { id: string; label: string; orderIds: Set<string> }
    >();
    const blockingOrders = pendingOrders.map((order) => {
      const tables = order.linkedTables.map(({ mesa }) => {
        const label = `Planta ${mesa.floor} - Mesa ${mesa.number}`;
        if (mesa.estado === MesaEstado.OCUPADO) {
          const current = occupiedTables.get(mesa.id) ?? {
            id: mesa.id,
            label,
            orderIds: new Set<string>(),
          };
          current.orderIds.add(order.id);
          occupiedTables.set(mesa.id, current);
        }
        return label;
      });
      return {
        id: order.id,
        invoiceNumber: order.invoiceNumber ?? undefined,
        status: order.status,
        tables,
      };
    });
    const expenses = shift.expenses.map((expense) => this.mapExpense(expense));
    const blockingTables = Array.from(occupiedTables.values()).map((table) => ({
      id: table.id,
      label: table.label,
      orderIds: Array.from(table.orderIds),
    }));

    const canClose =
      closeType === 'HANDOVER'
        ? true
        : blockingOrders.length === 0 && blockingTables.length === 0;

    return {
      shiftId: shift.id,
      openingAmount: shift.openingAmount.toNumber(),
      sales: {
        cash: sales.cash.toNumber(),
        card: sales.card.toNumber(),
        app: sales.app.toNumber(),
        total: sales.total.toNumber(),
        breakdown: sales.breakdown,
        totalCommission: sales.totalCommission.toNumber(),
        net: sales.net.toNumber(),
      },
      expenses,
      totalExpenses: totalExpenses.toNumber(),
      expectedCash: expectedCash.toNumber(),
      cashUsd,
      discrepancyThreshold: DEFAULT_DISCREPANCY_THRESHOLD,
      blockingOrders,
      blockingTables,
      canClose,
    };
  }

  private async getLiveSalesByShiftIds(shiftIds: string[]) {
    const result = new Map<
      string,
      ReturnType<PrismaShiftsRepository['summarizeSales']>
    >();
    if (shiftIds.length === 0) return result;

    if (typeof this.prisma.order?.findMany === 'function') {
      const orders = await this.prisma.order.findMany({
        where: {
          shiftId: { in: shiftIds },
          status: OrderStatus.PAID,
        },
        select: {
          shiftId: true,
          payments: {
            select: {
              method: true,
              methodConfigId: true,
              methodSnapshotName: true,
              methodType: true,
              currency: true,
              amount: true,
              commissionAmount: true,
            },
          },
        },
      });
      const buckets = new Map<
        string,
        Array<{
          method: PaymentMethod;
          methodConfigId: string | null;
          methodSnapshotName: string | null;
          methodType: string | null;
          currency: string | null;
          gross: Prisma.Decimal;
          commission: Prisma.Decimal;
          count: number;
        }>
      >();
      for (const shiftId of shiftIds) {
        buckets.set(shiftId, []);
      }
      for (const order of orders) {
        if (!order.shiftId) continue;
        const entries = buckets.get(order.shiftId);
        if (!entries) continue;
        for (const payment of order.payments) {
          entries.push({
            method: payment.method,
            methodConfigId: payment.methodConfigId,
            methodSnapshotName: payment.methodSnapshotName,
            methodType: payment.methodType,
            currency: payment.currency,
            gross: payment.amount,
            commission: payment.commissionAmount ?? new Prisma.Decimal(0),
            count: 1,
          });
        }
      }
      for (const [shiftId, entries] of buckets.entries()) {
        result.set(shiftId, this.summarizeSales(entries));
      }
      return result;
    }

    await Promise.all(
      shiftIds.map(async (shiftId) => {
        const sales = await this.prisma.$transaction((tx) =>
          this.getLiveSales(tx, shiftId),
        );
        result.set(shiftId, sales);
      }),
    );
    return result;
  }

  private async getLiveSales(tx: Prisma.TransactionClient, shiftId: string) {
    const groups = await tx.payment.groupBy({
      by: [
        'method',
        'methodConfigId',
        'methodSnapshotName',
        'methodType',
        'currency',
      ],
      where: { order: { shiftId, status: OrderStatus.PAID } },
      _sum: { amount: true, commissionAmount: true },
      _count: { _all: true },
    });
    return this.summarizeSales(
      groups.map((payment) => ({
        method: payment.method,
        methodConfigId: payment.methodConfigId,
        methodSnapshotName: payment.methodSnapshotName,
        methodType: payment.methodType,
        currency: payment.currency,
        gross: payment._sum.amount ?? new Prisma.Decimal(0),
        commission: payment._sum.commissionAmount ?? new Prisma.Decimal(0),
        count: payment._count._all,
      })),
    );
  }

  private async getUsdCash(
    tx: Prisma.TransactionClient,
    shiftId: string,
    equivalentNio: Prisma.Decimal,
  ): Promise<ShiftUsdCash> {
    const [snapshot] = await tx.$queryRaw<
      Array<{ original: Prisma.Decimal; incomplete: boolean }>
    >`
      SELECT COALESCE(SUM(
        CASE
          WHEN p."originalAmount" > 0 THEN p."originalAmount"
          WHEN p."exchangeRate" > 0 THEN p.amount / p."exchangeRate"
        END
      ), 0) AS original,
      COALESCE(BOOL_OR(
        COALESCE(p."originalAmount", 0) <= 0 AND COALESCE(p."exchangeRate", 0) <= 0
      ), false) AS incomplete
      FROM "Payment" p
      JOIN "Order" o ON o.id = p."orderId"
      WHERE o."shiftId" = ${shiftId}
        AND o.status = 'PAID' AND p.method = 'EFECTIVO'
        AND p.currency = 'USD' AND p.amount > 0
    `;
    const original = snapshot?.original;
    return {
      equivalentNio: equivalentNio.toNumber(),
      expectedUsd:
        !snapshot?.incomplete && original?.greaterThan(0)
          ? original.toNumber()
          : undefined,
    };
  }

  private summarizeSales(
    entries: Array<{
      method: PaymentMethod;
      methodConfigId: string | null;
      methodSnapshotName: string | null;
      methodType: string | null;
      currency: string | null;
      gross: Prisma.Decimal;
      commission: Prisma.Decimal;
      count: number;
    }>,
  ) {
    let cash = new Prisma.Decimal(0);
    let cashUsdNio = new Prisma.Decimal(0);
    let card = new Prisma.Decimal(0);
    let app = new Prisma.Decimal(0);
    let total = new Prisma.Decimal(0);
    const paymentGroups = new Map<
      string,
      {
        methodId: string;
        name: string;
        type: string;
        currency: string;
        transactionCount: number;
        grossAmount: Prisma.Decimal;
        commissionAmount: Prisma.Decimal;
        netAmount: Prisma.Decimal;
      }
    >();
    let totalCommission = new Prisma.Decimal(0);
    for (const payment of entries) {
      total = total.add(payment.gross);
      if (payment.method === PaymentMethod.EFECTIVO) {
        cash = cash.add(payment.gross);
        if (payment.currency === 'USD') {
          cashUsdNio = cashUsdNio.add(payment.gross);
        }
      }
      if (payment.method === PaymentMethod.TARJETA) {
        card = card.add(payment.gross);
      }
      if (payment.method === PaymentMethod.APP) {
        app = app.add(payment.gross);
      }
      const methodId = payment.methodConfigId ?? `legacy-${payment.method}`;
      totalCommission = totalCommission.add(payment.commission);
      const group = paymentGroups.get(methodId) ?? {
        methodId,
        name: payment.methodSnapshotName ?? payment.method,
        type: payment.methodType ?? payment.method,
        currency: payment.currency ?? 'NIO',
        transactionCount: 0,
        grossAmount: new Prisma.Decimal(0),
        commissionAmount: new Prisma.Decimal(0),
        netAmount: new Prisma.Decimal(0),
      };
      group.transactionCount += payment.count;
      group.grossAmount = group.grossAmount.add(payment.gross);
      group.commissionAmount = group.commissionAmount.add(payment.commission);
      group.netAmount = group.netAmount.add(
        payment.gross.sub(payment.commission),
      );
      paymentGroups.set(methodId, group);
    }

    return {
      cash,
      cashUsdNio,
      card,
      app,
      total,
      breakdown: [...paymentGroups.values()].map((group) => ({
        ...group,
        grossAmount: group.grossAmount.toNumber(),
        commissionAmount: group.commissionAmount.toNumber(),
        netAmount: group.netAmount.toNumber(),
      })),
      totalCommission,
      net: total.sub(totalCommission),
    };
  }

  private assertDenominationTotal(
    closingAmount: number,
    breakdown?: CashDenominationCount[],
  ): void {
    if (!breakdown) return;
    const counted = breakdown.reduce(
      (sum, entry) => sum + entry.denomination * entry.quantity,
      0,
    );
    if (Math.round(counted * 100) !== Math.round(closingAmount * 100)) {
      throw new BadRequestException(
        'El total del desglose por denominaciones no coincide con el efectivo contado.',
      );
    }
  }

  private mapExpense(expense: CashExpense) {
    return {
      id: expense.id,
      shiftId: expense.shiftId,
      amount: expense.amount.toNumber(),
      category: expense.category as unknown as CashExpenseCategoryDto,
      reason: expense.reason,
      voucherNumber: expense.voucherNumber ?? undefined,
      notes: expense.notes ?? undefined,
      cashierId: expense.cashierId ?? undefined,
      cashierSnapshotName: expense.cashierSnapshotName,
      createdAt: expense.createdAt,
      updatedAt: expense.updatedAt,
    };
  }

  private async mapWithLiveSales(row: ShiftWithExpenses): Promise<ShiftEntity> {
    if (row.status !== ShiftStatus.OPEN) return this.map(row);

    const sales = await this.prisma.$transaction((tx) =>
      this.getLiveSales(tx, row.id),
    );
    return this.applyLiveSales(row, sales);
  }

  private applyLiveSales(
    row: ShiftWithExpenses,
    sales: ReturnType<PrismaShiftsRepository['summarizeSales']>,
  ): ShiftEntity {
    const mapped = this.map(row);
    if (row.status !== ShiftStatus.OPEN) return mapped;

    const totalExpenses = row.expenses.reduce(
      (sum, expense) => sum.add(expense.amount),
      new Prisma.Decimal(0),
    );
    return {
      ...mapped,
      cashSales: sales.cash.toNumber(),
      cardSales: sales.card.toNumber(),
      appSales: sales.app.toNumber(),
      totalSales: sales.total.toNumber(),
      totalExpenses: totalExpenses.toNumber(),
      expectedCash: row.openingAmount
        .add(sales.cash)
        .sub(totalExpenses)
        .toNumber(),
      paymentBreakdown: sales.breakdown,
      totalPaymentCommission: sales.totalCommission.toNumber(),
      netSales: sales.net.toNumber(),
    };
  }

  private map(
    row: ShiftWithExpenses,
    closeType?: 'HANDOVER' | 'END_OF_DAY',
  ): ShiftEntity {
    const expenses = row.expenses.map((expense) => this.mapExpense(expense));
    const currentExpenseTotal = expenses.reduce(
      (sum, expense) => sum + expense.amount,
      0,
    );
    const totalExpenses =
      row.totalExpensesSnapshot?.toNumber() ?? currentExpenseTotal;
    const expectedCash =
      row.expectedCash?.toNumber() ??
      row.openingAmount.toNumber() + row.cashSales.toNumber() - totalExpenses;
    const cashDifference =
      row.cashDifference?.toNumber() ??
      (row.closingAmount
        ? row.closingAmount.toNumber() - expectedCash
        : undefined);
    const denominationSnapshot = row.denominationBreakdown;
    const multiCurrency =
      denominationSnapshot &&
      typeof denominationSnapshot === 'object' &&
      !Array.isArray(denominationSnapshot)
        ? denominationSnapshot
        : undefined;

    return {
      id: row.id,
      cashierId: row.cashierId ?? undefined,
      cashierSnapshotName: row.cashierSnapshotName,
      cashRegisterSnapshotName: row.cashRegisterSnapshotName ?? undefined,
      startTime: row.startTime,
      endTime: row.endTime ?? undefined,
      openingAmount: row.openingAmount.toNumber(),
      closingAmount: row.closingAmount?.toNumber() ?? undefined,
      cashSales: row.cashSales.toNumber(),
      cardSales: row.cardSales.toNumber(),
      appSales: row.appSales.toNumber(),
      totalSales: row.totalSales.toNumber(),
      totalExpenses,
      expectedCash,
      totalExpensesSnapshot: row.totalExpensesSnapshot?.toNumber() ?? undefined,
      cashDifference,
      declaredCardAmount: row.declaredCardAmount?.toNumber() ?? undefined,
      cardDifference: row.cardDifference?.toNumber() ?? undefined,
      declaredAppAmount: row.declaredAppAmount?.toNumber() ?? undefined,
      appDifference: row.appDifference?.toNumber() ?? undefined,
      totalDeclaredAmount: row.totalDeclaredAmount?.toNumber() ?? undefined,
      totalDifference: row.totalDifference?.toNumber() ?? undefined,
      discrepancyReason: row.discrepancyReason ?? undefined,
      authorizedById: row.authorizedById ?? undefined,
      authorizedBySnapshotName: row.authorizedBySnapshotName ?? undefined,
      authorizedByRole: row.authorizedByRole ?? undefined,
      denominationBreakdown: this.mapDenominations(
        multiCurrency?.nio ?? denominationSnapshot,
      ),
      usdDenominationBreakdown: this.mapDenominations(
        multiCurrency?.usd ?? null,
      ),
      cashByCurrency: this.mapCashByCurrency(multiCurrency?.cashByCurrency),
      paymentBreakdown: this.mapPaymentBreakdown(row.paymentBreakdown),
      totalPaymentCommission:
        row.totalPaymentCommission?.toNumber() ?? undefined,
      netSales: row.netSales?.toNumber() ?? undefined,
      status: row.status,
      closeType: closeType ?? row.closeType ?? undefined,
      notes: row.notes ?? undefined,
      expenses,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private mapCashByCurrency(
    value: Prisma.JsonValue | undefined,
  ): ShiftCashByCurrency | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return undefined;
    const {
      expectedNio,
      countedNio,
      expectedUsd,
      countedUsd,
      countedUsdEquivalentNio,
    } = value;
    if (
      typeof expectedNio === 'number' &&
      typeof countedNio === 'number' &&
      typeof expectedUsd === 'number' &&
      typeof countedUsd === 'number' &&
      typeof countedUsdEquivalentNio === 'number'
    ) {
      return {
        expectedNio,
        countedNio,
        expectedUsd,
        countedUsd,
        countedUsdEquivalentNio,
      };
    }
  }

  private mapDenominations(
    value: Prisma.JsonValue | null,
  ): CashDenominationCount[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const entries: CashDenominationCount[] = [];
    for (const item of value) {
      if (
        typeof item === 'object' &&
        item !== null &&
        !Array.isArray(item) &&
        typeof item.denomination === 'number' &&
        typeof item.quantity === 'number'
      ) {
        entries.push({
          denomination: item.denomination,
          quantity: item.quantity,
        });
      }
    }
    return entries.length > 0 ? entries : undefined;
  }

  private mapPaymentBreakdown(value: Prisma.JsonValue | null) {
    if (!Array.isArray(value)) return undefined;
    return value.flatMap((item) => {
      if (
        typeof item !== 'object' ||
        item === null ||
        Array.isArray(item) ||
        typeof item.methodId !== 'string' ||
        typeof item.name !== 'string'
      ) {
        return [];
      }
      return [
        {
          methodId: item.methodId,
          name: item.name,
          type: typeof item.type === 'string' ? item.type : 'OTHER',
          currency: typeof item.currency === 'string' ? item.currency : 'NIO',
          transactionCount:
            typeof item.transactionCount === 'number'
              ? item.transactionCount
              : 0,
          grossAmount:
            typeof item.grossAmount === 'number' ? item.grossAmount : 0,
          commissionAmount:
            typeof item.commissionAmount === 'number'
              ? item.commissionAmount
              : 0,
          netAmount: typeof item.netAmount === 'number' ? item.netAmount : 0,
        },
      ];
    });
  }
}
