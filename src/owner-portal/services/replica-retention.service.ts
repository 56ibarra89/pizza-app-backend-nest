import { ForbiddenException, Injectable, Optional } from '@nestjs/common';
import { OrderStatus, SyncOutboxStatus } from '@prisma/client';
import {
  getBusinessDateParts,
  getBusinessDayBounds,
  getBusinessTimeZone,
} from '../../common/time/business-time.util';
import { PrismaService } from '../../prisma/prisma.service';
import { SyncConfigService } from '../../sync/services/sync-config.service';
import { WriteAuthorityService } from '../../sync/services/write-authority.service';

export interface RetentionCutoffInfo {
  retentionMonths: number;
  timeZone: string;
  referenceManaguaYmd: string;
  cutoffManaguaYmd: string;
  cutoffStartUtc: Date;
}

export interface OrderRetentionSnapshot {
  id: string;
  status: OrderStatus;
  timestamp: Date;
  paidAt: Date | null;
  cancelledAt: Date | null;
  deliveredAt: Date | null;
  parentOrderId: string | null;
  shiftId: string | null;
  invoiceNumber: string | null;
}

export interface ReplicaRetentionExecutionReport {
  dryRun: boolean;
  eligibleNodeForPrune: boolean;
  nodeRole: string;
  operationalMode: string;
  retentionMonths: number;
  timeZone: string;
  cutoffManaguaYmd: string;
  cutoffStartUtcIso: string;
  governingDateRule: string;
  batchesProcessed: number;
  candidateOrdersCount: number;
  deletedOrdersCount: number;
  candidateShiftsCount: number;
  deletedShiftsCount: number;
  deletedCashExpensesCount: number;
  preserved: {
    openOrdersCount: number;
    unreconciledOutboxEntitiesCount: number;
    protectedBySplitFamilyCount: number;
    openShiftsCount: number;
  };
  sampleOrderCandidates: Array<{
    id: string;
    status: string;
    invoiceNumber: string | null;
    governingDateIso: string;
  }>;
  oldestCandidateDateIso: string | null;
  newestCandidateDateIso: string | null;
}

/**
 * Calcula el límite de retención móvil en meses calendario dentro de `America/Managua`.
 * Conserva íntegros los últimos `retentionMonths` meses comerciales (desde las 00:00:00.000
 * del día equivalente hace N meses en Managua).
 */
export function computeManaguaRetentionCutoff(
  now: Date = new Date(),
  retentionMonths = 12,
  timeZone: string = getBusinessTimeZone(),
): RetentionCutoffInfo {
  const parts = getBusinessDateParts(now, timeZone);
  const totalMonths = parts.year * 12 + (parts.month - 1) - retentionMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (((totalMonths % 12) + 12) % 12) + 1;
  const maxDayInMonth = new Date(
    Date.UTC(targetYear, targetMonth, 0),
  ).getUTCDate();
  const targetDay = Math.min(parts.day, maxDayInMonth);
  const cutoffManaguaYmd = [
    String(targetYear).padStart(4, '0'),
    String(targetMonth).padStart(2, '0'),
    String(targetDay).padStart(2, '0'),
  ].join('-');
  const bounds = getBusinessDayBounds(cutoffManaguaYmd, timeZone);

  return {
    retentionMonths,
    timeZone,
    referenceManaguaYmd: parts.ymd,
    cutoffManaguaYmd,
    cutoffStartUtc: bounds.startOfDay,
  };
}

/**
 * Fecha rectora para retención de un pedido/factura:
 * - Pagos posteriores: `paidAt` prevalece sobre `timestamp`, conservando 12 meses desde el cobro efectivo.
 * - Anulaciones cerca del límite: `cancelledAt` prevalece sobre `paidAt` y `timestamp`, conservando
 *   la factura anulada y su trazabilidad durante 12 meses desde su fecha de anulación.
 */
export function computeOrderRetentionGoverningDate(order: {
  timestamp: Date;
  paidAt?: Date | null;
  cancelledAt?: Date | null;
  deliveredAt?: Date | null;
}): Date {
  let maxMs = order.timestamp.getTime();
  for (const candidate of [order.paidAt, order.cancelledAt, order.deliveredAt]) {
    if (candidate instanceof Date) {
      const ms = candidate.getTime();
      if (!Number.isNaN(ms) && ms > maxMs) {
        maxMs = ms;
      }
    }
  }
  return new Date(maxMs);
}

export function evaluateOrderRetentionCandidates(params: {
  orders: OrderRetentionSnapshot[];
  cutoffStartUtc: Date;
  unreconciledOrderIds: ReadonlySet<string>;
}): {
  prunableOrders: Array<OrderRetentionSnapshot & { governingDate: Date }>;
  preservedOpenOrdersCount: number;
  protectedBySplitFamilyCount: number;
  protectedByUnreconciledCount: number;
} {
  const cutoffMs = params.cutoffStartUtc.getTime();
  let preservedOpenOrdersCount = 0;
  let protectedByUnreconciledCount = 0;

  const byId = new Map<
    string,
    OrderRetentionSnapshot & { governingDate: Date; rawOldEnough: boolean }
  >();
  const childrenByParent = new Map<string, string[]>();

  for (const order of params.orders) {
    const isTerminal =
      order.status === OrderStatus.PAID ||
      order.status === OrderStatus.CANCELLED;
    if (!isTerminal) {
      preservedOpenOrdersCount += 1;
    }
    const isUnreconciled = params.unreconciledOrderIds.has(order.id);
    if (isUnreconciled) {
      protectedByUnreconciledCount += 1;
    }
    const governingDate = computeOrderRetentionGoverningDate(order);
    const rawOldEnough =
      isTerminal && !isUnreconciled && governingDate.getTime() < cutoffMs;
    byId.set(order.id, { ...order, governingDate, rawOldEnough });

    if (order.parentOrderId) {
      const list = childrenByParent.get(order.parentOrderId) ?? [];
      list.push(order.id);
      childrenByParent.set(order.parentOrderId, list);
    }
  }

  let protectedBySplitFamilyCount = 0;
  const prunableOrders: Array<OrderRetentionSnapshot & { governingDate: Date }> =
    [];

  for (const entry of byId.values()) {
    if (!entry.rawOldEnough) {
      continue;
    }

    const rootParentId = entry.parentOrderId ?? entry.id;
    const parentEntry = byId.get(rootParentId);
    const childIds = childrenByParent.get(rootParentId) ?? [];

    // Si algún integrante de la familia de cuentas divididas sigue abierto, sin conciliar
    // o dentro de la ventana de 12 meses (o el padre está fuera del conjunto elegible),
    // se conserva la familia completa para evitar referencias huérfanas o totales parciales.
    const parentBlocked =
      entry.parentOrderId !== null && (!parentEntry || !parentEntry.rawOldEnough);
    const anyChildBlocked = childIds.some((childId) => {
      const child = byId.get(childId);
      return !child || !child.rawOldEnough;
    });

    if (parentBlocked || anyChildBlocked) {
      protectedBySplitFamilyCount += 1;
      continue;
    }

    prunableOrders.push(entry);
  }

  // Ordenar hijos primero (parentOrderId !== null) y luego padres por fecha rectora ascendente
  prunableOrders.sort((a, b) => {
    const aIsChild = a.parentOrderId !== null ? 0 : 1;
    const bIsChild = b.parentOrderId !== null ? 0 : 1;
    if (aIsChild !== bIsChild) return aIsChild - bIsChild;
    return a.governingDate.getTime() - b.governingDate.getTime();
  });

  return {
    prunableOrders,
    preservedOpenOrdersCount,
    protectedBySplitFamilyCount,
    protectedByUnreconciledCount,
  };
}

@Injectable()
export class ReplicaRetentionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly syncConfig: SyncConfigService,
    @Optional() private readonly writeAuthority?: WriteAuthorityService,
  ) {}

  isReplicaNodeEligibleForPrune(): boolean {
    return (
      this.syncConfig.getRole() === 'receiver' &&
      // En «Solo nube» este servidor tiene el único historial: no se poda.
      (this.writeAuthority?.getOperationalMode() ??
        this.syncConfig.getOperationalMode()) === 'read_only_query'
    );
  }

  async runRetention(params: {
    dryRun?: boolean;
    retentionMonths?: number;
    batchSize?: number;
    maxBatches?: number;
    now?: Date;
  } = {}): Promise<ReplicaRetentionExecutionReport> {
    const dryRun = params.dryRun !== false;
    const retentionMonths =
      params.retentionMonths ?? this.syncConfig.getReplicaRetentionMonths();
    const batchSize = Math.min(Math.max(params.batchSize ?? 200, 10), 1000);
    const maxBatches = Math.min(Math.max(params.maxBatches ?? 10, 1), 50);
    const now = params.now ?? new Date();

    const eligibleNode = this.isReplicaNodeEligibleForPrune();
    if (!dryRun && !eligibleNode) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'RETENTION_PRUNE_ONLY_ON_REPLICA',
        message:
          'La poda de retención de 12 meses solo está permitida en la réplica remota (Heroku en modo consulta). El servidor local conserva el historial completo.',
      });
    }

    const cutoff = computeManaguaRetentionCutoff(now, retentionMonths);

    const [
      openOrdersCount,
      openShiftsCount,
      unreconciledOutbox,
      candidateOrderRows,
    ] = await Promise.all([
      this.prisma.order.count({
        where: {
          status: {
            in: [
              OrderStatus.PENDING,
              OrderStatus.PREPARING,
              OrderStatus.READY,
              OrderStatus.DELIVERED,
            ],
          },
        },
      }),
      this.prisma.shift.count({
        where: { status: 'OPEN' },
      }),
      this.prisma.syncOutboxEvent.findMany({
        where: {
          status: {
            in: [SyncOutboxStatus.PENDING, SyncOutboxStatus.FAILED],
          },
        },
        select: { entityType: true, entityId: true },
      }),
      // Cargamos pedidos cuyo timestamp base sea anterior al límite, más sus familias split vinculadas
      this.prisma.order.findMany({
        where: {
          OR: [
            { timestamp: { lt: cutoff.cutoffStartUtc } },
            { parentOrder: { timestamp: { lt: cutoff.cutoffStartUtc } } },
            { splitOrders: { some: { timestamp: { lt: cutoff.cutoffStartUtc } } } },
          ],
        },
        select: {
          id: true,
          status: true,
          timestamp: true,
          paidAt: true,
          cancelledAt: true,
          deliveredAt: true,
          parentOrderId: true,
          shiftId: true,
          invoiceNumber: true,
        },
      }),
    ]);

    const unreconciledOrderIds = new Set<string>();
    const unreconciledShiftIds = new Set<string>();
    const unreconciledExpenseIds = new Set<string>();

    for (const ev of unreconciledOutbox) {
      if (ev.entityType === 'ORDER') unreconciledOrderIds.add(ev.entityId);
      if (ev.entityType === 'SHIFT') unreconciledShiftIds.add(ev.entityId);
      if (ev.entityType === 'CASH_EXPENSE') {
        unreconciledExpenseIds.add(ev.entityId);
      }
    }

    const evaluated = evaluateOrderRetentionCandidates({
      orders: candidateOrderRows,
      cutoffStartUtc: cutoff.cutoffStartUtc,
      unreconciledOrderIds,
    });

    const maxItemsToProcess = batchSize * maxBatches;
    const boundedOrders = evaluated.prunableOrders.slice(0, maxItemsToProcess);

    const prunableOrderIdSet = new Set(boundedOrders.map((o) => o.id));

    // Evaluar turnos cerrados anteriores al límite sin pedidos ni gastos recientes
    const oldClosedShifts = await this.prisma.shift.findMany({
      where: {
        status: 'CLOSED',
        startTime: { lt: cutoff.cutoffStartUtc },
        OR: [{ endTime: { lt: cutoff.cutoffStartUtc } }, { endTime: null }],
      },
      select: {
        id: true,
        startTime: true,
        endTime: true,
        orders: { select: { id: true } },
        expenses: { select: { id: true, createdAt: true } },
      },
    });

    const prunableShifts = oldClosedShifts.filter((shift) => {
      if (unreconciledShiftIds.has(shift.id)) return false;
      const anchor = shift.endTime ?? shift.startTime;
      if (anchor.getTime() >= cutoff.cutoffStartUtc.getTime()) return false;
      // En vista previa usamos todos los pedidos candidatos; en ejecución real solo los que saldrán en esta corrida
      const orderPool = dryRun
        ? new Set(evaluated.prunableOrders.map((o) => o.id))
        : prunableOrderIdSet;
      const hasRemainingOrders = shift.orders.some(
        (o) => !orderPool.has(o.id),
      );
      if (hasRemainingOrders) return false;
      const hasProtectedExpenses = shift.expenses.some(
        (exp) =>
          exp.createdAt.getTime() >= cutoff.cutoffStartUtc.getTime() ||
          unreconciledExpenseIds.has(exp.id),
      );
      return !hasProtectedExpenses;
    });

    let deletedOrdersCount = 0;
    let deletedShiftsCount = 0;
    let deletedCashExpensesCount = 0;
    let batchesProcessed = 0;

    if (!dryRun) {
      for (
        let offset = 0;
        offset < boundedOrders.length;
        offset += batchSize
      ) {
        const batch = boundedOrders.slice(offset, offset + batchSize);
        const batchIds = batch.map((o) => o.id);
        await this.prisma.$transaction(async (tx) => {
          const childIds = batch
            .filter((o) => o.parentOrderId !== null)
            .map((o) => o.id);
          const parentIds = batch
            .filter((o) => o.parentOrderId === null)
            .map((o) => o.id);

          if (childIds.length > 0) {
            const res = await tx.order.deleteMany({
              where: { id: { in: childIds } },
            });
            deletedOrdersCount += res.count;
          }
          if (parentIds.length > 0) {
            const res = await tx.order.deleteMany({
              where: { id: { in: parentIds } },
            });
            deletedOrdersCount += res.count;
          }
          await tx.syncEntityVersion.deleteMany({
            where: { entityType: 'ORDER', entityId: { in: batchIds } },
          });
        });
        batchesProcessed += 1;
      }

      const boundedShifts = prunableShifts.slice(0, maxItemsToProcess);
      for (
        let offset = 0;
        offset < boundedShifts.length;
        offset += batchSize
      ) {
        const shiftBatch = boundedShifts.slice(offset, offset + batchSize);
        const shiftIds = shiftBatch.map((s) => s.id);
        const expenseIds = shiftBatch.flatMap((s) =>
          s.expenses.map((e) => e.id),
        );
        await this.prisma.$transaction(async (tx) => {
          if (expenseIds.length > 0) {
            const expRes = await tx.cashExpense.deleteMany({
              where: { id: { in: expenseIds } },
            });
            deletedCashExpensesCount += expRes.count;
            await tx.syncEntityVersion.deleteMany({
              where: {
                entityType: 'CASH_EXPENSE',
                entityId: { in: expenseIds },
              },
            });
          }
          const shiftRes = await tx.shift.deleteMany({
            where: {
              id: { in: shiftIds },
              orders: { none: {} },
            },
          });
          deletedShiftsCount += shiftRes.count;
          await tx.syncEntityVersion.deleteMany({
            where: { entityType: 'SHIFT', entityId: { in: shiftIds } },
          });
        });
        batchesProcessed += 1;
      }
    }

    const dates = evaluated.prunableOrders.map((o) =>
      o.governingDate.getTime(),
    );
    const oldestCandidateDateIso =
      dates.length > 0 ? new Date(Math.min(...dates)).toISOString() : null;
    const newestCandidateDateIso =
      dates.length > 0 ? new Date(Math.max(...dates)).toISOString() : null;

    return {
      dryRun,
      eligibleNodeForPrune: eligibleNode,
      nodeRole: this.syncConfig.getRole(),
      operationalMode: this.syncConfig.getOperationalMode(),
      retentionMonths,
      timeZone: cutoff.timeZone,
      cutoffManaguaYmd: cutoff.cutoffManaguaYmd,
      cutoffStartUtcIso: cutoff.cutoffStartUtc.toISOString(),
      governingDateRule:
        'max(timestamp, paidAt, cancelledAt, deliveredAt) en America/Managua; pagos posteriores y anulaciones cercanas al límite extienden la conservación 12 meses desde ese hito.',
      batchesProcessed,
      candidateOrdersCount: evaluated.prunableOrders.length,
      deletedOrdersCount,
      candidateShiftsCount: prunableShifts.length,
      deletedShiftsCount,
      deletedCashExpensesCount,
      preserved: {
        openOrdersCount,
        unreconciledOutboxEntitiesCount:
          unreconciledOrderIds.size +
          unreconciledShiftIds.size +
          unreconciledExpenseIds.size,
        protectedBySplitFamilyCount: evaluated.protectedBySplitFamilyCount,
        openShiftsCount,
      },
      sampleOrderCandidates: evaluated.prunableOrders.slice(0, 10).map((o) => ({
        id: o.id,
        status: o.status,
        invoiceNumber: o.invoiceNumber,
        governingDateIso: o.governingDate.toISOString(),
      })),
      oldestCandidateDateIso,
      newestCandidateDateIso,
    };
  }
}
