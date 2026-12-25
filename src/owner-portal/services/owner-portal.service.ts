import { Injectable, Optional } from '@nestjs/common';
import type { OrderStatus } from '@prisma/client';
import { AppConfigService } from '../../app-config/services/app-config.service';
import type { OrderStatusDto } from '../../orders/dto/order-status.dto';
import { toOrderResponseDto } from '../../orders/mappers/orders.mapper';
import { OrdersService } from '../../orders/services/orders.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ReportsService } from '../../reports/reports.service';
import { SyncConfigService } from '../../sync/services/sync-config.service';
import { SyncStatusService } from '../../sync/services/sync-status.service';
import { WriteAuthorityService } from '../../sync/services/write-authority.service';
import type {
  OwnerCurrencyTotalDto,
  OwnerFreshnessSummaryDto,
  OwnerOrderStatusCountsDto,
  OwnerOverviewResponseDto,
} from '../dto/owner-portal.dto';
import {
  buildInvoicePdf,
  type InvoiceCompanyMetadata,
} from '../pdf/invoice-pdf.builder';

const SIXTY_SECOND_TARGET = 60;

function readRecordField(
  data: unknown,
  key: string,
): string | number | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return undefined;
  }
  const value = (data as Record<string, unknown>)[key];
  if (typeof value === 'string' || typeof value === 'number') {
    return value;
  }
  return undefined;
}

@Injectable()
export class OwnerPortalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reports: ReportsService,
    private readonly orders: OrdersService,
    private readonly appConfig: AppConfigService,
    private readonly syncConfig: SyncConfigService,
    private readonly syncStatus: SyncStatusService,
    @Optional() private readonly writeAuthority?: WriteAuthorityService,
  ) {}

  async getOverview(params: {
    startDate: Date;
    endDate: Date;
    timezoneOffsetMinutes: number;
    now?: Date;
  }): Promise<OwnerOverviewResponseDto> {
    const now = params.now ?? new Date();
    const [salesReport, orderStatusCounts, freshness] = await Promise.all([
      this.reports.getSalesReport({
        startDate: params.startDate,
        endDate: params.endDate,
        timezoneOffsetMinutes: params.timezoneOffsetMinutes,
      }),
      this.getOrderStatusCounts(params.startDate, params.endDate),
      this.getFreshnessSummary(now),
    ]);

    const currencyMap = new Map<string, OwnerCurrencyTotalDto>();
    for (const row of salesReport.paymentBreakdown) {
      const currency = (row.currency || 'NIO').toUpperCase();
      const existing = currencyMap.get(currency) ?? {
        currency,
        originalAmount: 0,
        baseAmountNio: 0,
        transactionCount: 0,
      };
      existing.baseAmountNio += row.amount;
      existing.transactionCount += row.transactionCount;
      if (currency === 'NIO') {
        existing.originalAmount = (existing.originalAmount ?? 0) + row.amount;
      } else if (
        existing.originalAmount !== null &&
        row.originalAmount !== undefined
      ) {
        existing.originalAmount += row.originalAmount;
      } else {
        existing.originalAmount = null;
      }
      currencyMap.set(currency, existing);
    }

    const currencyTotals = [...currencyMap.values()].sort((a, b) => {
      if (a.currency === 'NIO') return -1;
      if (b.currency === 'NIO') return 1;
      return b.baseAmountNio - a.baseAmountNio;
    });

    return {
      salesReport,
      currencyTotals,
      orderStatusCounts,
      freshness,
    };
  }

  async listOrders(params: {
    startDate: Date;
    endDate: Date;
    page: number;
    pageSize: number;
    search?: string;
    paymentMethodId?: string;
    view: 'all' | 'invoices';
    statuses?: OrderStatusDto[];
  }) {
    const result = await this.orders.listHistory(params);
    return {
      items: result.items.map(toOrderResponseDto),
      total: result.total,
      page: params.page,
      pageSize: params.pageSize,
      totalPages: Math.ceil(result.total / params.pageSize),
      paymentMethodOptions: result.paymentMethodOptions,
    };
  }

  async getOrderDetail(id: string) {
    const order = await this.orders.getById(id);
    return toOrderResponseDto(order);
  }

  async generateOrderInvoicePdf(
    id: string,
    generatedAt = new Date(),
  ): Promise<{ buffer: Buffer; filename: string }> {
    const [order, empresaCfg, generalCfg, dgiCfg] = await Promise.all([
      this.orders.getById(id),
      this.appConfig.getByIdOrDefault('empresa_config'),
      this.appConfig.getByIdOrDefault('general_config'),
      this.appConfig.getByIdOrDefault('dgi_resolution'),
    ]);

    const company: InvoiceCompanyMetadata = {
      businessName:
        String(readRecordField(empresaCfg?.data, 'businessName') ?? '').trim() ||
        'Pizza To Go',
      ruc: String(readRecordField(empresaCfg?.data, 'ruc') ?? '').trim(),
      address: String(readRecordField(empresaCfg?.data, 'address') ?? '').trim(),
      phone: String(readRecordField(empresaCfg?.data, 'phone') ?? '').trim(),
      email: String(readRecordField(empresaCfg?.data, 'email') ?? '').trim(),
      ticketFooter:
        String(readRecordField(empresaCfg?.data, 'ticketFooter') ?? '').trim() ||
        '¡Gracias por su compra! Vuelva pronto.',
      currencyCode:
        String(readRecordField(generalCfg?.data, 'currencyCode') ?? '').trim() ||
        'NIO',
      currencySymbol:
        String(
          readRecordField(generalCfg?.data, 'currencySymbol') ?? '',
        ).trim() || 'C$',
      dgiResolutionNumber: String(
        readRecordField(dgiCfg?.data, 'resolutionNumber') ?? '',
      ).trim(),
      dgiStartNumber:
        typeof readRecordField(dgiCfg?.data, 'startNumber') === 'number'
          ? (readRecordField(dgiCfg?.data, 'startNumber') as number)
          : undefined,
      dgiEndNumber:
        typeof readRecordField(dgiCfg?.data, 'endNumber') === 'number'
          ? (readRecordField(dgiCfg?.data, 'endNumber') as number)
          : undefined,
    };

    const { buffer, filename } = buildInvoicePdf({
      order,
      company,
      generatedAt,
    });
    return { buffer, filename };
  }

  async getFreshnessSummary(now = new Date()): Promise<OwnerFreshnessSummaryDto> {
    const isCloudPrimary = this.writeAuthority?.isCloudPrimary() ?? false;
    const operationalMode = isCloudPrimary
      ? 'cloud_primary'
      : this.syncConfig.getOperationalMode();
    const thresholds = this.syncConfig.getFreshnessThresholdsSeconds();

    if (operationalMode === 'local' || isCloudPrimary) {
      return {
        operationalMode,
        targetVisibilitySeconds: SIXTY_SECOND_TARGET,
        staleThresholdSeconds: thresholds.staleSeconds,
        unknownThresholdSeconds: thresholds.unknownSeconds,
        lastConfirmedBatchAt: now.toISOString(),
        lastReplicatedEventAt: now.toISOString(),
        ageSinceLastBatchSeconds: 0,
        freshnessStatus: 'UP_TO_DATE',
        meetsSixtySecondTarget: true,
        hasPendingGaps: false,
        hasActiveSyncError: false,
        lastSyncError: null,
        serverTimestamp: now.toISOString(),
        notice: isCloudPrimary
          ? 'Consulta directa sobre la nube, donde vende el negocio (datos confirmados al instante).'
          : 'Consulta directa sobre el servidor local del negocio (datos confirmados al instante).',
      };
    }

    const checkpoints = await this.syncStatus.getCheckpoints(now);
    const latest = [...checkpoints].sort((a, b) => {
      const aMs = a.lastBatchReceivedAt ? Date.parse(a.lastBatchReceivedAt) : 0;
      const bMs = b.lastBatchReceivedAt ? Date.parse(b.lastBatchReceivedAt) : 0;
      return bMs - aMs;
    })[0];

    if (!latest) {
      return {
        operationalMode,
        targetVisibilitySeconds: SIXTY_SECOND_TARGET,
        staleThresholdSeconds: thresholds.staleSeconds,
        unknownThresholdSeconds: thresholds.unknownSeconds,
        lastConfirmedBatchAt: null,
        lastReplicatedEventAt: null,
        ageSinceLastBatchSeconds: null,
        freshnessStatus: 'UNKNOWN',
        meetsSixtySecondTarget: false,
        hasPendingGaps: false,
        hasActiveSyncError: false,
        lastSyncError: null,
        serverTimestamp: now.toISOString(),
        notice:
          'Aún no se registran lotes confirmados desde el servidor local. Verifica que la carga inicial o la sincronización estén activas.',
      };
    }

    const hasPendingGaps = latest.pendingGaps.length > 0;
    const hasActiveSyncError = Boolean(latest.lastError);
    const age = latest.ageSinceLastBatchSeconds;
    const meetsSixtySecondTarget =
      latest.freshnessStatus === 'UP_TO_DATE' &&
      age !== null &&
      age <= SIXTY_SECOND_TARGET;

    let notice: string;
    if (hasPendingGaps || hasActiveSyncError) {
      notice =
        'Atención: existen cambios pendientes o un error de sincronización reportado desde el servidor local. Los totales mostrados corresponden al último lote confirmado.';
    } else if (latest.freshnessStatus === 'UP_TO_DATE') {
      notice = `Datos al día: último lote confirmado hace ${age ?? 0}s (objetivo <= ${SIXTY_SECOND_TARGET}s).`;
    } else if (latest.freshnessStatus === 'DELAYED') {
      const minutes = Math.max(1, Math.floor((age ?? 0) / 60));
      notice = `Última confirmación recibida hace ${minutes} min. Si hubo ventas nuevas en local y no aparecen en 60s, el local podría estar sin internet; si no ha habido ventas recientes, el emisor no envía tráfico vacío para ahorrar horas Eco.`;
    } else {
      notice =
        'Sin señal reciente del servidor local. Se muestra la última información confirmada.';
    }

    return {
      operationalMode,
      targetVisibilitySeconds: SIXTY_SECOND_TARGET,
      staleThresholdSeconds: thresholds.staleSeconds,
      unknownThresholdSeconds: thresholds.unknownSeconds,
      lastConfirmedBatchAt: latest.lastBatchReceivedAt,
      lastReplicatedEventAt: latest.lastEventTimestamp,
      ageSinceLastBatchSeconds: age,
      freshnessStatus: latest.freshnessStatus,
      meetsSixtySecondTarget,
      hasPendingGaps,
      hasActiveSyncError,
      lastSyncError: latest.lastError,
      serverTimestamp: now.toISOString(),
      notice,
    };
  }

  private async getOrderStatusCounts(
    startDate: Date,
    endDate: Date,
  ): Promise<OwnerOrderStatusCountsDto> {
    const dateRange = { gte: startDate, lte: endDate };
    const grouped = await this.prisma.order.groupBy({
      by: ['status'],
      where: {
        AND: [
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
        ],
      },
      _count: { _all: true },
    });

    const counts: OwnerOrderStatusCountsDto = {
      pending: 0,
      preparing: 0,
      ready: 0,
      delivered: 0,
      paid: 0,
      cancelled: 0,
      total: 0,
    };

    const statusKeyMap: Record<
      OrderStatus,
      keyof Omit<OwnerOrderStatusCountsDto, 'total'>
    > = {
      PENDING: 'pending',
      PREPARING: 'preparing',
      READY: 'ready',
      DELIVERED: 'delivered',
      PAID: 'paid',
      CANCELLED: 'cancelled',
    };

    for (const entry of grouped) {
      const key = statusKeyMap[entry.status];
      if (key) {
        counts[key] += entry._count._all;
        counts.total += entry._count._all;
      }
    }

    return counts;
  }
}
