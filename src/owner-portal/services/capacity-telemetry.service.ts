import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SyncConfigService } from '../../sync/services/sync-config.service';

export type CapacityAlertLevel = 'OK' | 'WARNING_70' | 'CRITICAL_85';

export const CAPACITY_WARNING_PERCENT = 70;
export const CAPACITY_CRITICAL_PERCENT = 85;
const MB_BYTES = 1024 * 1024;

export interface TableStorageBreakdownDto {
  tableName: string;
  tableBytes: number;
  indexBytes: number;
  totalBytes: number;
  totalMb: number;
  estimatedRows: number;
}

export interface PostgresCapacityReportDto {
  measuredAt: string;
  planMaxMb: number;
  usedBytes: number;
  usedMb: number;
  usagePercent: number;
  warningThresholdPercent: number;
  criticalThresholdPercent: number;
  warningThresholdMb: number;
  criticalThresholdMb: number;
  alertLevel: CapacityAlertLevel;
  recommendation: string;
  counts: {
    orders: number;
    orderItems: number;
    payments: number;
    shifts: number;
    syncOutboxEvents: number;
    syncReceipts: number;
  };
  projection12Months: {
    observedOrdersCount: number;
    estimatedBytesPerOrderWithIndexes: number;
    projectedOrders12MonthsAt100PerDay: number;
    projectedTotalMbAt100OrdersPerDay: number;
    projectedPercentAt100OrdersPerDay: number;
    projectedAlertLevelAt100OrdersPerDay: CapacityAlertLevel;
  };
  topTables: TableStorageBreakdownDto[];
}

export function evaluatePostgresCapacityThresholds(
  usedMb: number,
  planMaxMb: number,
): {
  usagePercent: number;
  warningThresholdMb: number;
  criticalThresholdMb: number;
  alertLevel: CapacityAlertLevel;
  recommendation: string;
} {
  const safeMax = planMaxMb > 0 ? planMaxMb : 1024;
  const usagePercent = Number(((usedMb / safeMax) * 100).toFixed(2));
  const warningThresholdMb = Number(
    ((safeMax * CAPACITY_WARNING_PERCENT) / 100).toFixed(2),
  );
  const criticalThresholdMb = Number(
    ((safeMax * CAPACITY_CRITICAL_PERCENT) / 100).toFixed(2),
  );

  if (usagePercent >= CAPACITY_CRITICAL_PERCENT) {
    return {
      usagePercent,
      warningThresholdMb,
      criticalThresholdMb,
      alertLevel: 'CRITICAL_85',
      recommendation:
        'Revisión urgente (>= 85 % del plan): ejecutar vista previa y poda de retención de 12 meses/recibos vencidos o evaluar ampliación del plan de PostgreSQL en Heroku.',
    };
  }
  if (usagePercent >= CAPACITY_WARNING_PERCENT) {
    return {
      usagePercent,
      warningThresholdMb,
      criticalThresholdMb,
      alertLevel: 'WARNING_70',
      recommendation:
        'Aviso preventivo (>= 70 % del plan): verificar calendario de poda móvil de 12 meses y crecimiento de tablas/índices.',
    };
  }
  return {
    usagePercent,
    warningThresholdMb,
    criticalThresholdMb,
    alertLevel: 'OK',
    recommendation:
      'Capacidad de PostgreSQL dentro del margen operativo saludable (< 70 %).',
  };
}

export function projectTwelveMonthPostgresFootprint(params: {
  currentUsedBytes: number;
  commercialTablesBytes: number;
  observedOrdersCount: number;
  planMaxMb: number;
  dailyOrdersAssumption?: number;
}): PostgresCapacityReportDto['projection12Months'] {
  const dailyOrders = params.dailyOrdersAssumption ?? 100;
  const projectedOrders12Months = dailyOrders * 365;
  // Si aún no hay ventas suficientes, usamos una estimación conservadora de 6.5 KB por pedido
  // (incluyendo Order, ~3 OrderItems, extras, Payment, índices B-Tree y recibos retenidos).
  const fallbackBytesPerOrder = 6656;
  const estimatedBytesPerOrder =
    params.observedOrdersCount >= 25 && params.commercialTablesBytes > 0
      ? Math.max(
          2048,
          Math.ceil(params.commercialTablesBytes / params.observedOrdersCount),
        )
      : fallbackBytesPerOrder;

  const nonCommercialBaselineBytes = Math.max(
    11.5 * MB_BYTES,
    params.currentUsedBytes - params.commercialTablesBytes,
  );
  const projectedTotalBytes =
    nonCommercialBaselineBytes +
    projectedOrders12Months * estimatedBytesPerOrder;
  const projectedTotalMb = Number((projectedTotalBytes / MB_BYTES).toFixed(2));
  const evalProjected = evaluatePostgresCapacityThresholds(
    projectedTotalMb,
    params.planMaxMb,
  );

  return {
    observedOrdersCount: params.observedOrdersCount,
    estimatedBytesPerOrderWithIndexes: estimatedBytesPerOrder,
    projectedOrders12MonthsAt100PerDay: projectedOrders12Months,
    projectedTotalMbAt100OrdersPerDay: projectedTotalMb,
    projectedPercentAt100OrdersPerDay: evalProjected.usagePercent,
    projectedAlertLevelAt100OrdersPerDay: evalProjected.alertLevel,
  };
}

@Injectable()
export class CapacityTelemetryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly syncConfig: SyncConfigService,
  ) {}

  async getCapacityReport(now = new Date()): Promise<PostgresCapacityReportDto> {
    const planMaxMb = this.syncConfig.getPostgresPlanMaxMb();

    const [
      dbSizeRows,
      tableRows,
      orders,
      orderItems,
      payments,
      shifts,
      syncOutboxEvents,
      syncReceipts,
    ] = await Promise.all([
      this.prisma.$queryRaw<Array<{ size_bytes: bigint | number }>>`
        SELECT pg_database_size(current_database()) AS size_bytes
      `,
      this.prisma.$queryRaw<
        Array<{
          table_name: string;
          table_bytes: bigint | number;
          index_bytes: bigint | number;
          total_bytes: bigint | number;
          estimated_rows: number;
        }>
      >`
        SELECT
          c.relname AS table_name,
          pg_relation_size(c.oid) AS table_bytes,
          pg_indexes_size(c.oid) AS index_bytes,
          pg_total_relation_size(c.oid) AS total_bytes,
          GREATEST(c.reltuples, 0)::float8 AS estimated_rows
        FROM pg_class c
        INNER JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
        ORDER BY pg_total_relation_size(c.oid) DESC
        LIMIT 15
      `,
      this.prisma.order.count(),
      this.prisma.orderItem.count(),
      this.prisma.payment.count(),
      this.prisma.shift.count(),
      this.prisma.syncOutboxEvent.count(),
      this.prisma.syncReceipt.count(),
    ]);

    const usedBytes = Number(dbSizeRows[0]?.size_bytes ?? 0);
    const usedMb = Number((usedBytes / MB_BYTES).toFixed(2));
    const thresholdEval = evaluatePostgresCapacityThresholds(usedMb, planMaxMb);

    const topTables: TableStorageBreakdownDto[] = tableRows.map((row) => {
      const totalBytes = Number(row.total_bytes ?? 0);
      return {
        tableName: row.table_name,
        tableBytes: Number(row.table_bytes ?? 0),
        indexBytes: Number(row.index_bytes ?? 0),
        totalBytes,
        totalMb: Number((totalBytes / MB_BYTES).toFixed(3)),
        estimatedRows: Math.round(Number(row.estimated_rows ?? 0)),
      };
    });

    const commercialTableNames = new Set([
      'Order',
      'OrderItem',
      'OrderItemExtra',
      'OrderTable',
      'Payment',
      'Shift',
      'CashExpense',
    ]);
    const commercialTablesBytes = topTables
      .filter((t) => commercialTableNames.has(t.tableName))
      .reduce((sum, t) => sum + t.totalBytes, 0);

    const projection12Months = projectTwelveMonthPostgresFootprint({
      currentUsedBytes: usedBytes,
      commercialTablesBytes,
      observedOrdersCount: orders,
      planMaxMb,
    });

    return {
      measuredAt: now.toISOString(),
      planMaxMb,
      usedBytes,
      usedMb,
      usagePercent: thresholdEval.usagePercent,
      warningThresholdPercent: CAPACITY_WARNING_PERCENT,
      criticalThresholdPercent: CAPACITY_CRITICAL_PERCENT,
      warningThresholdMb: thresholdEval.warningThresholdMb,
      criticalThresholdMb: thresholdEval.criticalThresholdMb,
      alertLevel: thresholdEval.alertLevel,
      recommendation: thresholdEval.recommendation,
      counts: {
        orders,
        orderItems,
        payments,
        shifts,
        syncOutboxEvents,
        syncReceipts,
      },
      projection12Months,
      topTables,
    };
  }
}
