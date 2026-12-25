import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  CorrelativoStatus,
  MesaEstado,
  Prisma,
  SyncOutboxStatus,
} from '@prisma/client';
import {
  getBusinessDateParts,
  getBusinessDayBounds,
} from '../../common/time/business-time.util';
import { PrismaService } from '../../prisma/prisma.service';
import type {
  ReceiveSyncBatchDto,
  SyncEventEnvelopeDto,
} from '../dto/sync-batch.dto';
import type { SyncRemoteCheckpointDto } from '../dto/sync-status.dto';
import {
  SYNC_CONTRACT_VERSION,
  type SyncEntityType,
  type SyncOperationType,
} from '../entities/sync-payload.types';
import { SyncConfigService } from './sync-config.service';
import { SyncReceiverService } from './sync-receiver.service';
import { SyncSenderService } from './sync-sender.service';
import { SyncStatusService } from './sync-status.service';
import {
  WriteAuthorityService,
  type WriteAuthoritySnapshotDto,
} from './write-authority.service';

export type ReconciliationResolutionAction =
  | 'KEEP_CLOUD'
  | 'REQUEUE_LOCAL'
  | 'MANUAL_ADJUSTMENT';

export interface SyncOutboxExportResponseDto {
  authority: WriteAuthoritySnapshotDto;
  checkpoints: SyncRemoteCheckpointDto[];
  originId: string;
  highestSequenceInStore: number;
  maxGenerationInStore: number;
  hasMore: boolean;
  batch: ReceiveSyncBatchDto | null;
  serverTimestamp: string;
}

export interface ContingencyExportTransport {
  fetchOutboxExport(params: {
    remoteBaseUrl: string;
    sharedToken: string;
    afterSequence: number;
    limit: number;
    originId?: string;
    generation?: number;
  }): Promise<SyncOutboxExportResponseDto>;
}

const defaultHttpExportTransport: ContingencyExportTransport = {
  async fetchOutboxExport(params) {
    const url = new URL(
      `${params.remoteBaseUrl.replace(/\/+$/, '')}/sync/export-outbox`,
    );
    url.searchParams.set('afterSequence', String(params.afterSequence));
    url.searchParams.set('limit', String(params.limit));
    if (params.originId) {
      url.searchParams.set('originId', params.originId);
    }
    if (params.generation !== undefined) {
      url.searchParams.set('generation', String(params.generation));
    }

    const response = await fetch(url.toString(), {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${params.sharedToken}`,
      },
    });
    const body = (await response.json().catch(() => null)) as
      | (SyncOutboxExportResponseDto & { message?: unknown })
      | null;

    if (!response.ok || !body) {
      const detail = Array.isArray(body?.message)
        ? body.message.join(', ')
        : typeof body?.message === 'string'
          ? body.message
          : `HTTP ${response.status}`;
      throw new Error(
        `No se pudo exportar outbox de contingencia desde Heroku: ${detail}`,
      );
    }
    return body;
  },
};

export interface ReconciliationItemDto {
  id: string;
  outboxEventId: string | null;
  originId: string;
  generation: number;
  sequenceNumber: number;
  entityType: string;
  entityId: string;
  operation: string;
  conflictCode: string;
  severity: string;
  status: string;
  businessDate: string;
  tableIds: string[];
  shiftId: string | null;
  invoiceNumber: string | null;
  paymentReferences: string[];
  summary: string;
  localPayload: Record<string, unknown>;
  cloudSnapshot: Record<string, unknown> | null;
  resolutionAction: string | null;
  resolutionNotes: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CutoverCurrencySummaryDto {
  currency: string;
  originalAmount: number;
  baseAmountNio: number;
  transactionCount: number;
}

export interface CutoverVerificationReportDto {
  businessDate: string;
  localOperationalMode: string;
  localGeneration: number;
  pendingReconciliationCount: number;
  duplicateActiveTables: Array<{ tableId: string; orderIds: string[] }>;
  duplicateInvoiceNumbers: Array<{ invoiceNumber: string; orderIds: string[] }>;
  correlativoWatermarkAdjustments: Array<{
    correlativoId: string;
    prefix: string;
    storedCurrentNumber: number;
    requiredNextNumber: number;
  }>;
  commercialSummary: {
    openOrdersCount: number;
    occupiedTablesCount: number;
    openShiftsCount: number;
    todayPaidOrdersCount: number;
    todayCancelledOrdersCount: number;
    todayTotalBilledNio: number;
    todayPaymentsByCurrency: CutoverCurrencySummaryDto[];
  };
  remoteVerification: {
    checked: boolean;
    reachable: boolean;
    remoteOriginId: string | null;
    remoteOperationalMode: string | null;
    remoteWriteEnabled: boolean | null;
    remoteGeneration: number | null;
    remoteHighestSequence: number | null;
    localAppliedRemoteSequence: number;
    allContingencyEventsApplied: boolean;
    error: string | null;
  };
  readyToReopenLocal: boolean;
  blockingReasons: string[];
  suggestedNextLocalGeneration: number;
  verifiedAt: string;
}

function asRecord(val: unknown): Record<string, unknown> {
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return {};
}

function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
}

@Injectable()
export class ContingencyRecoveryService {
  private readonly logger = new Logger(ContingencyRecoveryService.name);
  private exportTransport: ContingencyExportTransport =
    defaultHttpExportTransport;

  constructor(
    private readonly prisma: PrismaService,
    private readonly syncConfig: SyncConfigService,
    private readonly writeAuthority: WriteAuthorityService,
    private readonly syncReceiver: SyncReceiverService,
    private readonly syncStatus: SyncStatusService,
    @Optional() private readonly syncSender?: SyncSenderService,
  ) {}

  setExportTransportForTesting(transport: ContingencyExportTransport): void {
    this.exportTransport = transport;
  }

  /**
   * Ejecutado en Heroku: exporta eventos de SyncOutboxEvent generados durante contingencia
   * junto con sus checkpoints para que el servidor local en modo recuperación los descargue.
   */
  async exportOutboxSlice(query: {
    originId?: string;
    generation?: number;
    afterSequence?: number;
    limit?: number;
  }): Promise<SyncOutboxExportResponseDto> {
    const targetOrigin =
      query.originId?.trim() || this.syncConfig.getOriginId();
    const afterSeq = Math.max(0, Math.trunc(Number(query.afterSequence ?? 0)));
    const boundedLimit = Math.min(
      200,
      Math.max(1, Math.trunc(Number(query.limit ?? 100))),
    );

    const [authority, checkpoints, latestForOrigin, candidateRows] =
      await Promise.all([
        Promise.resolve(this.writeAuthority.getSnapshot()),
        this.syncStatus.getCheckpoints(),
        this.prisma.syncOutboxEvent.findFirst({
          where: {
            originId: targetOrigin,
            ...(query.generation !== undefined
              ? { generation: query.generation }
              : {}),
          },
          orderBy: { sequenceNumber: 'desc' },
          select: { sequenceNumber: true, generation: true },
        }),
        this.prisma.syncOutboxEvent.findMany({
          where: {
            originId: targetOrigin,
            ...(query.generation !== undefined
              ? { generation: query.generation }
              : {}),
            sequenceNumber: { gt: BigInt(afterSeq) },
          },
          orderBy: { sequenceNumber: 'asc' },
          take: boundedLimit + 1,
        }),
      ]);

    const highestSequenceInStore = latestForOrigin
      ? Number(latestForOrigin.sequenceNumber)
      : 0;
    const maxGenerationInStore = Math.max(
      authority.generation,
      latestForOrigin?.generation ?? 1,
    );

    if (candidateRows.length === 0) {
      return {
        authority,
        checkpoints,
        originId: targetOrigin,
        highestSequenceInStore,
        maxGenerationInStore,
        hasMore: false,
        batch: null,
        serverTimestamp: new Date().toISOString(),
      };
    }

    const hasMoreByLimit = candidateRows.length > boundedLimit;
    const pageRows = hasMoreByLimit
      ? candidateRows.slice(0, boundedLimit)
      : candidateRows;

    // Agrupar por una sola generación para cumplir el contrato ReceiveSyncBatchDto
    const batchGen = pageRows[0].generation;
    const homogeneousRows: typeof pageRows = [];
    for (const row of pageRows) {
      if (row.generation !== batchGen) break;
      homogeneousRows.push(row);
    }
    const hasMore =
      hasMoreByLimit || homogeneousRows.length < pageRows.length;

    const envelopes: SyncEventEnvelopeDto[] = [];
    for (let i = 0; i < homogeneousRows.length; i += 1) {
      const row = homogeneousRows[i];
      let prevSeq: number | null = null;
      if (
        i > 0 &&
        homogeneousRows[i - 1].sequenceNumber === row.sequenceNumber - 1n
      ) {
        prevSeq = Number(homogeneousRows[i - 1].sequenceNumber);
      } else {
        const predecessor = await this.prisma.syncOutboxEvent.findFirst({
          where: {
            originId: targetOrigin,
            generation: batchGen,
            sequenceNumber: { lt: row.sequenceNumber },
          },
          orderBy: { sequenceNumber: 'desc' },
          select: { sequenceNumber: true },
        });
        prevSeq = predecessor ? Number(predecessor.sequenceNumber) : null;
      }

      envelopes.push({
        eventId: row.id,
        sequenceNumber: Number(row.sequenceNumber),
        previousCommittedSequence: prevSeq,
        schemaVersion: row.schemaVersion,
        entityType: row.entityType as SyncEntityType,
        entityId: row.entityId,
        operation: row.operation as SyncOperationType,
        entityVersionAt: row.entityVersionAt.toISOString(),
        businessDate: row.businessDate,
        payload: asRecord(row.payload),
      });
    }

    // Los usuarios sólo aparecen en la copia hacia un local en «Solo nube».
    await this.syncSender?.attachUserCredentials?.(envelopes);

    return {
      authority,
      checkpoints,
      originId: targetOrigin,
      highestSequenceInStore,
      maxGenerationInStore,
      hasMore,
      batch: {
        contractVersion: SYNC_CONTRACT_VERSION,
        originId: targetOrigin,
        generation: batchGen,
        sentAt: new Date().toISOString(),
        events: envelopes,
      },
      serverTimestamp: new Date().toISOString(),
    };
  }

  /**
   * Ejecutado en el servidor local en modo recuperación:
   * 1. Consulta el checkpoint que Heroku alcanzó a confirmar de la generación local previa.
   * 2. Registra en la Bandeja de Conciliación cualquier cambio local previo a la caída que nunca llegó a Heroku.
   * 3. Descarga y aplica idempotentemente los lotes de contingencia de Heroku vía SyncReceiverService
   *    (sin disparar cobros, impresión térmica, consumo de correlativos ni eventos de cocina).
   */
  async pullContingencyFromHeroku(options?: {
    maxBatches?: number;
  }): Promise<{
    batchesPulled: number;
    eventsApplied: number;
    eventsAlreadyConfirmed: number;
    eventsSuperseded: number;
    quarantinedLocalEventsCount: number;
    pendingReconciliationCount: number;
    remoteOriginId: string;
    remoteOperationalMode: string;
    remoteWriteEnabled: boolean;
    remoteHighestSequence: number;
    localAppliedRemoteSequence: number;
  }> {
    if (this.syncConfig.getRole() === 'receiver') {
      throw new BadRequestException(
        'La recepción inversa de contingencia sólo puede ejecutarse en el servidor local primario.',
      );
    }
    this.assertNotCloudOnly();

    const localMode = this.writeAuthority.getOperationalMode();
    if (localMode !== 'recovery' && localMode !== 'fenced_isolated') {
      throw new ConflictException({
        statusCode: 409,
        code: 'LOCAL_NOT_IN_RECOVERY_MODE',
        message: `El servidor local está en modo "${localMode}". Para recibir operaciones de contingencia desde Heroku debe estar bloqueado en "recovery" o "fenced_isolated".`,
      });
    }

    const remoteBaseUrl = this.syncConfig.getRemoteBaseUrl() ?? 'http://remote-test.local';
    const sharedToken = this.syncConfig.getSharedToken() ?? '';
    if (!this.syncConfig.getRemoteBaseUrl() && this.exportTransport === defaultHttpExportTransport) {
      throw new BadRequestException(
        'SYNC_REMOTE_URL y SYNC_SHARED_TOKEN deben estar configurados en el servidor local para recuperar datos desde Heroku.',
      );
    }

    const maxBatches = Math.min(100, Math.max(1, options?.maxBatches ?? 25));

    // Sondeo inicial para conocer originId remoto y checkpoints confirmados por Heroku
    const initialProbe = await this.exportTransport.fetchOutboxExport({
      remoteBaseUrl,
      sharedToken,
      afterSequence: 0,
      limit: 1,
    });

    const remoteOriginId = initialProbe.originId;
    const localOriginId = this.syncConfig.getOriginId();
    const localGeneration = this.writeAuthority.getEffectiveGeneration();

    // Determinar hasta qué secuencia local alcanzó a confirmar Heroku antes de la caída
    const localCheckpointOnRemote = initialProbe.checkpoints.find(
      (cp) =>
        cp.originId === localOriginId && cp.generation === localGeneration,
    );
    const confirmedLocalSequence = localCheckpointOnRemote
      ? localCheckpointOnRemote.contiguousSequence
      : 0;

    // 1. Aislar en Bandeja de Conciliación los eventos locales previos a la caída que nunca llegaron a Heroku
    const quarantinedLocalEventsCount =
      await this.quarantineUnsentLocalOutboxEvents(confirmedLocalSequence);

    // 2. Determinar desde qué secuencia remota reanudar la descarga en local
    const existingRemoteCheckpoints = await this.prisma.syncOriginCheckpoint.findMany({
      where: { originId: remoteOriginId },
      orderBy: { highestSequenceSeen: 'desc' },
    });
    let afterSequence =
      existingRemoteCheckpoints.length > 0
        ? Math.min(
            ...existingRemoteCheckpoints.map((cp) =>
              Number(cp.contiguousSequence),
            ),
          )
        : 0;
    if (existingRemoteCheckpoints.length === 1) {
      afterSequence = Number(existingRemoteCheckpoints[0].contiguousSequence);
    } else if (existingRemoteCheckpoints.length > 1) {
      const latestCp = existingRemoteCheckpoints.reduce((acc, item) =>
        Number(item.contiguousSequence) > Number(acc.contiguousSequence)
          ? item
          : acc,
      );
      afterSequence = Number(latestCp.contiguousSequence);
    }

    let batchesPulled = 0;
    let eventsApplied = 0;
    let eventsAlreadyConfirmed = 0;
    let eventsSuperseded = 0;
    let lastExport = initialProbe;

    while (batchesPulled < maxBatches) {
      const slice = await this.exportTransport.fetchOutboxExport({
        remoteBaseUrl,
        sharedToken,
        originId: remoteOriginId,
        afterSequence,
        limit: 100,
      });
      lastExport = slice;

      if (!slice.batch || slice.batch.events.length === 0) {
        break;
      }

      const receiveResult = await this.syncReceiver.receiveBatch(slice.batch);
      if (receiveResult.rejectedEvents.length > 0) {
        const firstRejected = receiveResult.rejectedEvents[0];
        throw new ConflictException({
          statusCode: 409,
          code: 'CONTINGENCY_REVERSE_SYNC_EVENT_REJECTED',
          rejectedEvents: receiveResult.rejectedEvents,
          message: `Error aplicando evento de contingencia ${firstRejected.eventId} (seq ${firstRejected.sequenceNumber}): ${firstRejected.error}`,
        });
      }

      batchesPulled += 1;
      eventsApplied += receiveResult.confirmedEventIds.length;
      eventsAlreadyConfirmed += receiveResult.alreadyConfirmedIds.length;
      eventsSuperseded += receiveResult.supersededEventIds.length;

      const lastEventInSlice =
        slice.batch.events[slice.batch.events.length - 1];
      afterSequence = Math.max(afterSequence, lastEventInSlice.sequenceNumber);

      if (!slice.hasMore) {
        break;
      }
    }

    // 3. Actualizar snapshots comparativos de nube en los ítems pendientes de conciliación
    await this.refreshCloudSnapshotsForPendingReconciliation();

    const pendingReconciliationCount = await this.countPendingReconciliation();

    return {
      batchesPulled,
      eventsApplied,
      eventsAlreadyConfirmed,
      eventsSuperseded,
      quarantinedLocalEventsCount,
      pendingReconciliationCount,
      remoteOriginId,
      remoteOperationalMode: lastExport.authority.operationalMode,
      remoteWriteEnabled: lastExport.authority.writeEnabled,
      remoteHighestSequence: lastExport.highestSequenceInStore,
      localAppliedRemoteSequence: afterSequence,
    };
  }

  private async quarantineUnsentLocalOutboxEvents(
    confirmedLocalSequence: number,
  ): Promise<number> {
    const localOriginId = this.syncConfig.getOriginId();
    const localGeneration = this.writeAuthority.getEffectiveGeneration();

    const unsentEvents = await this.prisma.syncOutboxEvent.findMany({
      where: {
        originId: localOriginId,
        generation: { lte: localGeneration },
        OR: [
          { sequenceNumber: { gt: BigInt(confirmedLocalSequence) } },
          { status: { not: SyncOutboxStatus.CONFIRMED } },
        ],
      },
      orderBy: { sequenceNumber: 'asc' },
    });

    let createdOrUpdatedCount = 0;
    for (const ev of unsentEvents) {
      if (Number(ev.sequenceNumber) <= confirmedLocalSequence && ev.status === SyncOutboxStatus.CONFIRMED) {
        continue;
      }

      const existingItem = await this.prisma.reconciliationItem.findUnique({
        where: { outboxEventId: ev.id },
      });
      if (existingItem) {
        continue;
      }

      const payload = asRecord(ev.payload);
      const classified = this.classifyUnsentLocalEvent({
        entityType: ev.entityType,
        entityId: ev.entityId,
        operation: ev.operation,
        sequenceNumber: Number(ev.sequenceNumber),
        businessDate: ev.businessDate,
        payload,
      });

      await this.prisma.reconciliationItem.create({
        data: {
          outboxEventId: ev.id,
          originId: ev.originId,
          generation: ev.generation,
          sequenceNumber: ev.sequenceNumber,
          entityType: ev.entityType,
          entityId: ev.entityId,
          operation: ev.operation,
          conflictCode: classified.conflictCode,
          severity: 'BLOCKING',
          status: 'PENDING_REVIEW',
          businessDate: ev.businessDate,
          tableIds: classified.tableIds as unknown as Prisma.InputJsonValue,
          shiftId: classified.shiftId,
          invoiceNumber: classified.invoiceNumber,
          paymentReferences:
            classified.paymentReferences as unknown as Prisma.InputJsonValue,
          summary: classified.summary,
          localPayload: payload as Prisma.InputJsonValue,
          cloudSnapshot: Prisma.JsonNull,
        },
      });
      createdOrUpdatedCount += 1;
    }

    return createdOrUpdatedCount;
  }

  private classifyUnsentLocalEvent(params: {
    entityType: string;
    entityId: string;
    operation: string;
    sequenceNumber: number;
    businessDate: string;
    payload: Record<string, unknown>;
  }): {
    conflictCode: string;
    tableIds: string[];
    shiftId: string | null;
    invoiceNumber: string | null;
    paymentReferences: string[];
    summary: string;
  } {
    const { payload } = params;
    const tableIds = asStringArray(payload.linkedTables);
    const shiftId =
      typeof payload.shiftId === 'string' && payload.shiftId.trim()
        ? payload.shiftId.trim()
        : params.entityType === 'SHIFT'
          ? params.entityId
          : null;
    const invoiceNumber =
      typeof payload.invoiceNumber === 'string' && payload.invoiceNumber.trim()
        ? payload.invoiceNumber.trim()
        : null;

    const paymentReferences: string[] = [];
    if (Array.isArray(payload.payments)) {
      for (const p of payload.payments) {
        const rec = asRecord(p);
        if (typeof rec.reference === 'string' && rec.reference.trim()) {
          paymentReferences.push(rec.reference.trim());
        }
      }
    }

    if (params.entityType === 'ORDER') {
      const status = String(payload.status ?? '').toUpperCase();
      const total = payload.total !== undefined ? `C$${String(payload.total)}` : '';
      if (invoiceNumber) {
        return {
          conflictCode: 'UNSENT_LOCAL_INVOICE',
          tableIds,
          shiftId,
          invoiceNumber,
          paymentReferences,
          summary: `Factura local ${invoiceNumber} (orden ${params.entityId}, ${total}, seq #${params.sequenceNumber}) emitida antes de la caída y no replicada a Heroku.`,
        };
      }
      if (status === 'PAID' || paymentReferences.length > 0) {
        return {
          conflictCode: 'UNSENT_LOCAL_PAID_ORDER',
          tableIds,
          shiftId,
          invoiceNumber,
          paymentReferences,
          summary: `Cobro local en orden ${params.entityId} (${total}, seq #${params.sequenceNumber}) confirmado en servidor local antes de la caída sin llegar a Heroku.`,
        };
      }
      if (tableIds.length > 0) {
        return {
          conflictCode: 'UNSENT_LOCAL_TABLE_ORDER',
          tableIds,
          shiftId,
          invoiceNumber,
          paymentReferences,
          summary: `Cuenta local abierta en mesa(s) ${tableIds.join(', ')} (orden ${params.entityId}, estado ${status || 'PENDING'}, seq #${params.sequenceNumber}) no replicada antes de contingencia.`,
        };
      }
      return {
        conflictCode: 'UNSENT_LOCAL_ORDER',
        tableIds,
        shiftId,
        invoiceNumber,
        paymentReferences,
        summary: `Pedido local ${params.entityId} (${params.operation}, estado ${status || 'N/A'}, seq #${params.sequenceNumber}) pendiente de conciliar.`,
      };
    }

    if (params.entityType === 'SHIFT' || params.entityType === 'CASH_EXPENSE') {
      return {
        conflictCode: 'UNSENT_LOCAL_SHIFT_MOVEMENT',
        tableIds,
        shiftId,
        invoiceNumber,
        paymentReferences,
        summary: `Movimiento local de caja (${params.entityType} ${params.entityId}, seq #${params.sequenceNumber}) registrado antes de la caída sin confirmar en Heroku.`,
      };
    }

    if (params.entityType === 'CORRELATIVO') {
      return {
        conflictCode: 'UNSENT_LOCAL_CORRELATIVO',
        tableIds,
        shiftId,
        invoiceNumber,
        paymentReferences,
        summary: `Avance local de correlativo ${params.entityId} (seq #${params.sequenceNumber}) previo a la contingencia.`,
      };
    }

    return {
      conflictCode: 'UNSENT_LOCAL_MUTATION',
      tableIds,
      shiftId,
      invoiceNumber,
      paymentReferences,
      summary: `Cambio local ${params.entityType} ${params.entityId} (${params.operation}, seq #${params.sequenceNumber}) no replicado antes de la contingencia.`,
    };
  }

  private async refreshCloudSnapshotsForPendingReconciliation(): Promise<void> {
    const pendingItems = await this.prisma.reconciliationItem.findMany({
      where: { status: 'PENDING_REVIEW' },
      take: 200,
    });

    for (const item of pendingItems) {
      const tableIds = asStringArray(item.tableIds);
      const snapshot: Record<string, unknown> = {};

      if (item.entityType === 'ORDER') {
        const currentOrder = await this.prisma.order.findUnique({
          where: { id: item.entityId },
          select: {
            id: true,
            status: true,
            total: true,
            invoiceNumber: true,
            updatedAt: true,
            linkedTables: { select: { tableId: true } },
          },
        });
        snapshot.sameIdOrder = currentOrder
          ? {
              id: currentOrder.id,
              status: currentOrder.status,
              total: currentOrder.total.toString(),
              invoiceNumber: currentOrder.invoiceNumber,
              updatedAt: currentOrder.updatedAt.toISOString(),
              linkedTables: currentOrder.linkedTables.map((lt) => lt.tableId),
            }
          : null;
      }

      if (tableIds.length > 0) {
        const activeOrdersOnTables = await this.prisma.order.findMany({
          where: {
            status: { notIn: ['PAID', 'CANCELLED'] },
            linkedTables: { some: { tableId: { in: tableIds } } },
          },
          select: {
            id: true,
            status: true,
            total: true,
            updatedAt: true,
            linkedTables: { select: { tableId: true } },
          },
        });
        snapshot.activeOrdersOnAffectedTables = activeOrdersOnTables.map((o) => ({
          id: o.id,
          status: o.status,
          total: o.total.toString(),
          updatedAt: o.updatedAt.toISOString(),
          linkedTables: o.linkedTables.map((lt) => lt.tableId),
        }));
      }

      if (item.shiftId) {
        const shift = await this.prisma.shift.findUnique({
          where: { id: item.shiftId },
          select: {
            id: true,
            status: true,
            openingAmount: true,
            closingAmount: true,
            totalSales: true,
          },
        });
        snapshot.shiftState = shift
          ? {
              id: shift.id,
              status: shift.status,
              openingAmount: shift.openingAmount.toString(),
              closingAmount: shift.closingAmount?.toString() ?? null,
              totalSales: shift.totalSales.toString(),
            }
          : null;
      }

      await this.prisma.reconciliationItem.update({
        where: { id: item.id },
        data: {
          cloudSnapshot: snapshot as Prisma.InputJsonValue,
        },
      });
    }
  }

  async listReconciliationItems(statusFilter?: string): Promise<{
    pendingReviewCount: number;
    resolvedCount: number;
    totalCount: number;
    items: ReconciliationItemDto[];
  }> {
    const [pendingReviewCount, resolvedCount, rows] = await Promise.all([
      this.prisma.reconciliationItem.count({
        where: { status: 'PENDING_REVIEW' },
      }),
      this.prisma.reconciliationItem.count({
        where: { status: { not: 'PENDING_REVIEW' } },
      }),
      this.prisma.reconciliationItem.findMany({
        where: statusFilter ? { status: statusFilter } : undefined,
        orderBy: [{ status: 'asc' }, { sequenceNumber: 'asc' }],
        take: 200,
      }),
    ]);

    return {
      pendingReviewCount,
      resolvedCount,
      totalCount: pendingReviewCount + resolvedCount,
      items: rows.map((row) => this.mapReconciliationRow(row)),
    };
  }

  async resolveReconciliationItem(params: {
    id: string;
    action: ReconciliationResolutionAction;
    notes: string;
    actorUsername: string;
  }): Promise<ReconciliationItemDto> {
    const existing = await this.prisma.reconciliationItem.findUnique({
      where: { id: params.id },
    });
    if (!existing) {
      throw new NotFoundException('Elemento de conciliación no encontrado.');
    }
    if (existing.status !== 'PENDING_REVIEW') {
      throw new ConflictException(
        `El elemento de conciliación ya fue resuelto con estado "${existing.status}".`,
      );
    }

    const localPayload = asRecord(existing.localPayload);
    const isPaidOrInvoicedLocalOrder =
      existing.entityType === 'ORDER' &&
      (String(localPayload.status ?? '').toUpperCase() === 'PAID' ||
        Boolean(existing.invoiceNumber));

    if (params.action === 'KEEP_CLOUD' && isPaidOrInvoicedLocalOrder) {
      throw new ConflictException({
        statusCode: 409,
        code: 'PAID_LOCAL_ORDER_REQUIRES_EXPLICIT_FISCAL_RESOLUTION',
        message:
          'Una orden local cobrada o con número de factura emitido no puede descartarse con KEEP_CLOUD. Usa REQUEUE_LOCAL para conservarla y enviarla a Heroku si es válida, o MANUAL_ADJUSTMENT documentando el comprobante físico.',
      });
    }

    if (params.action === 'REQUEUE_LOCAL' && existing.invoiceNumber) {
      const collidingOrders = await this.prisma.order.findMany({
        where: {
          invoiceNumber: existing.invoiceNumber,
          id: { not: existing.entityId },
        },
        select: { id: true },
      });
      if (collidingOrders.length > 0) {
        throw new ConflictException({
          statusCode: 409,
          code: 'REQUEUE_INVOICE_COLLISION',
          message: `No se puede reencolar la factura local ${existing.invoiceNumber} porque colisiona con la orden ${collidingOrders[0].id}. Resuélvelo mediante MANUAL_ADJUSTMENT.`,
        });
      }
    }

    const now = new Date();
    const statusLabel =
      params.action === 'KEEP_CLOUD'
        ? 'RESOLVED_KEEP_CLOUD'
        : params.action === 'REQUEUE_LOCAL'
          ? 'RESOLVED_REQUEUE_LOCAL'
          : 'RESOLVED_MANUAL_ADJUSTMENT';

    const updated = await this.prisma.$transaction(async (tx) => {
      if (params.action === 'KEEP_CLOUD' && existing.entityType === 'ORDER') {
        const localDraft = await tx.order.findUnique({
          where: { id: existing.entityId },
          select: {
            id: true,
            status: true,
            invoiceNumber: true,
            linkedTables: { select: { tableId: true } },
          },
        });
        // Si el pedido local previo a la caída era un borrador no pagado y aún retiene mesas en local,
        // se anula y libera sus vínculos de mesa para que prevalezca únicamente la cuenta confirmada en nube.
        if (
          localDraft &&
          localDraft.status !== 'PAID' &&
          localDraft.status !== 'CANCELLED' &&
          !localDraft.invoiceNumber
        ) {
          const affectedTableIds = localDraft.linkedTables.map(
            (lt) => lt.tableId,
          );
          await tx.order.update({
            where: { id: localDraft.id },
            data: {
              status: 'CANCELLED',
              cancelledAt: now,
              cancelReason: `Conciliación post-contingencia (prevalece nube): ${params.notes}`,
              cancellationReasonLabel: 'Conciliación post-contingencia',
              linkedTables: { deleteMany: {} },
            },
          });
          // Actualizar estado de mesa a DISPONIBLE sólo si ninguna otra orden activa la ocupa
          for (const tableId of affectedTableIds) {
            const otherActive = await tx.order.count({
              where: {
                id: { not: localDraft.id },
                status: { notIn: ['PAID', 'CANCELLED'] },
                linkedTables: { some: { tableId } },
              },
            });
            if (otherActive === 0) {
              await tx.mesa.updateMany({
                where: { id: tableId },
                data: { estado: MesaEstado.DISPONIBLE },
              });
            }
          }
        }
      }

      if (existing.outboxEventId) {
        await tx.syncOutboxEvent.updateMany({
          where: { id: existing.outboxEventId },
          data: {
            status: SyncOutboxStatus.CONFIRMED,
            confirmedAt: now,
            lastError: `CONCILIADO:${statusLabel}`,
          },
        });
      }

      return tx.reconciliationItem.update({
        where: { id: existing.id },
        data: {
          status: statusLabel,
          resolutionAction: params.action,
          resolutionNotes: params.notes.trim(),
          resolvedBy: params.actorUsername,
          resolvedAt: now,
        },
      });
    });

    return this.mapReconciliationRow(updated);
  }

  /**
   * Fase 6: Lista de verificación previa al corte coordinado para devolver la operación al servidor local.
   */
  async getCutoverVerification(options?: {
    skipRemoteProbe?: boolean;
  }): Promise<CutoverVerificationReportDto> {
    const now = new Date();
    const businessDate = getBusinessDateParts(now).ymd;
    const { startOfDay, endOfDay } = getBusinessDayBounds(now);
    const authoritySnap = this.writeAuthority.getSnapshot();

    const [
      pendingReconciliationCount,
      activeOrders,
      occupiedTablesCount,
      openShiftsCount,
      invoicedOrders,
      correlativos,
      todayPaidOrders,
      todayCancelledOrdersCount,
      checkpoints,
    ] = await Promise.all([
      this.countPendingReconciliation(),
      this.prisma.order.findMany({
        where: { status: { notIn: ['PAID', 'CANCELLED'] } },
        select: {
          id: true,
          linkedTables: { select: { tableId: true } },
        },
      }),
      this.prisma.mesa.count({
        where: { estado: MesaEstado.OCUPADO },
      }),
      this.prisma.shift.count({
        where: { status: 'OPEN' },
      }),
      this.prisma.order.findMany({
        where: { invoiceNumber: { not: null } },
        select: {
          id: true,
          invoiceNumber: true,
          invoiceCorrelativoId: true,
          invoiceIssuedNumber: true,
        },
      }),
      this.prisma.correlativo.findMany({
        select: {
          id: true,
          prefix: true,
          currentNumber: true,
          endNumber: true,
          status: true,
        },
      }),
      this.prisma.order.findMany({
        where: {
          status: 'PAID',
          OR: [
            { paidAt: { gte: startOfDay, lte: endOfDay } },
            { paidAt: null, timestamp: { gte: startOfDay, lte: endOfDay } },
          ],
        },
        select: {
          id: true,
          total: true,
          payments: {
            select: {
              amount: true,
              currency: true,
              originalAmount: true,
            },
          },
        },
      }),
      this.prisma.order.count({
        where: {
          status: 'CANCELLED',
          cancelledAt: { gte: startOfDay, lte: endOfDay },
        },
      }),
      this.prisma.syncOriginCheckpoint.findMany(),
    ]);

    // 1. Verificar máximo 1 orden activa por mesa
    const tableOrdersMap = new Map<string, string[]>();
    for (const ord of activeOrders) {
      for (const lt of ord.linkedTables) {
        const list = tableOrdersMap.get(lt.tableId) ?? [];
        list.push(ord.id);
        tableOrdersMap.set(lt.tableId, list);
      }
    }
    const duplicateActiveTables = [...tableOrdersMap.entries()]
      .filter(([, orderIds]) => orderIds.length > 1)
      .map(([tableId, orderIds]) => ({ tableId, orderIds }));

    // 2. Verificar cero números de factura duplicados
    const invoiceOrdersMap = new Map<string, string[]>();
    const maxIssuedByCorrelativo = new Map<string, number>();
    for (const ord of invoicedOrders) {
      if (ord.invoiceNumber) {
        const list = invoiceOrdersMap.get(ord.invoiceNumber) ?? [];
        list.push(ord.id);
        invoiceOrdersMap.set(ord.invoiceNumber, list);
      }
      if (
        ord.invoiceCorrelativoId &&
        typeof ord.invoiceIssuedNumber === 'number'
      ) {
        const prevMax =
          maxIssuedByCorrelativo.get(ord.invoiceCorrelativoId) ?? 0;
        if (ord.invoiceIssuedNumber > prevMax) {
          maxIssuedByCorrelativo.set(
            ord.invoiceCorrelativoId,
            ord.invoiceIssuedNumber,
          );
        }
      }
    }
    const duplicateInvoiceNumbers = [...invoiceOrdersMap.entries()]
      .filter(([, orderIds]) => orderIds.length > 1)
      .map(([invoiceNumber, orderIds]) => ({ invoiceNumber, orderIds }));

    // 3. Verificar marcas de agua de correlativos
    const correlativoWatermarkAdjustments: CutoverVerificationReportDto['correlativoWatermarkAdjustments'] =
      [];
    for (const corr of correlativos) {
      const maxIssued = maxIssuedByCorrelativo.get(corr.id);
      if (maxIssued !== undefined && corr.currentNumber <= maxIssued) {
        correlativoWatermarkAdjustments.push({
          correlativoId: corr.id,
          prefix: corr.prefix ?? '',
          storedCurrentNumber: corr.currentNumber,
          requiredNextNumber: maxIssued + 1,
        });
      }
    }

    // 4. Totales comerciales del día de negocio en America/Managua por moneda
    let todayTotalBilledNio = 0;
    const currencyBuckets = new Map<string, CutoverCurrencySummaryDto>();
    for (const ord of todayPaidOrders) {
      todayTotalBilledNio += Number(ord.total);
      for (const p of ord.payments) {
        const curr = (p.currency || 'NIO').toUpperCase();
        const baseAmt = Number(p.amount);
        const origAmt =
          p.originalAmount !== null && p.originalAmount !== undefined
            ? Number(p.originalAmount)
            : baseAmt;
        const bucket = currencyBuckets.get(curr) ?? {
          currency: curr,
          originalAmount: 0,
          baseAmountNio: 0,
          transactionCount: 0,
        };
        bucket.originalAmount = Number(
          (bucket.originalAmount + origAmt).toFixed(2),
        );
        bucket.baseAmountNio = Number(
          (bucket.baseAmountNio + baseAmt).toFixed(2),
        );
        bucket.transactionCount += 1;
        currencyBuckets.set(curr, bucket);
      }
    }

    // 5. Verificación remota de Heroku (período de contingencia cerrado y último lote aplicado)
    const remoteVerification: CutoverVerificationReportDto['remoteVerification'] =
      {
        checked: false,
        reachable: false,
        remoteOriginId: null,
        remoteOperationalMode: null,
        remoteWriteEnabled: null,
        remoteGeneration: null,
        remoteHighestSequence: null,
        localAppliedRemoteSequence: 0,
        allContingencyEventsApplied: false,
        error: null,
      };

    const hasRemoteConfig =
      Boolean(this.syncConfig.getRemoteBaseUrl()) ||
      this.exportTransport !== defaultHttpExportTransport;

    let maxSeenGeneration = Math.max(
      authoritySnap.generation,
      ...checkpoints.map((cp) => cp.generation),
    );

    if (!options?.skipRemoteProbe && hasRemoteConfig) {
      remoteVerification.checked = true;
      try {
        const probe = await this.exportTransport.fetchOutboxExport({
          remoteBaseUrl:
            this.syncConfig.getRemoteBaseUrl() ?? 'http://remote-test.local',
          sharedToken: this.syncConfig.getSharedToken() ?? '',
          afterSequence: 0,
          limit: 1,
        });
        remoteVerification.reachable = true;
        remoteVerification.remoteOriginId = probe.originId;
        remoteVerification.remoteOperationalMode =
          probe.authority.operationalMode;
        remoteVerification.remoteWriteEnabled = probe.authority.writeEnabled;
        remoteVerification.remoteGeneration = probe.authority.generation;
        remoteVerification.remoteHighestSequence = probe.highestSequenceInStore;

        maxSeenGeneration = Math.max(
          maxSeenGeneration,
          probe.maxGenerationInStore,
          probe.authority.generation,
        );

        const remoteCheckpointsInLocal = checkpoints.filter(
          (cp) => cp.originId === probe.originId,
        );
        const appliedSeq =
          remoteCheckpointsInLocal.length > 0
            ? Math.max(
                ...remoteCheckpointsInLocal.map((cp) =>
                  Number(cp.contiguousSequence),
                ),
              )
            : 0;
        remoteVerification.localAppliedRemoteSequence = appliedSeq;
        remoteVerification.allContingencyEventsApplied =
          appliedSeq >= probe.highestSequenceInStore;
      } catch (err) {
        remoteVerification.error =
          err instanceof Error ? err.message : String(err);
      }
    }

    const blockingReasons: string[] = [];
    if (
      authoritySnap.operationalMode !== 'recovery' &&
      authoritySnap.operationalMode !== 'fenced_isolated'
    ) {
      blockingReasons.push(
        `El servidor local está en modo "${authoritySnap.operationalMode}" (debe estar en "recovery" o "fenced_isolated" para ejecutar el corte de reapertura).`,
      );
    }
    if (pendingReconciliationCount > 0) {
      blockingReasons.push(
        `Existen ${pendingReconciliationCount} operación(es) locales en la Bandeja de Conciliación pendientes de revisar y resolver.`,
      );
    }
    if (duplicateActiveTables.length > 0) {
      blockingReasons.push(
        `Se detectaron mesas con más de una cuenta activa: ${duplicateActiveTables
          .map((d) => `${d.tableId} (${d.orderIds.join(', ')})`)
          .join('; ')}.`,
      );
    }
    if (duplicateInvoiceNumbers.length > 0) {
      blockingReasons.push(
        `Se detectaron números de factura duplicados: ${duplicateInvoiceNumbers
          .map((d) => d.invoiceNumber)
          .join(', ')}.`,
      );
    }
    if (remoteVerification.checked) {
      if (!remoteVerification.reachable) {
        blockingReasons.push(
          `No se pudo verificar el cierre de contingencia en Heroku: ${
            remoteVerification.error ?? 'sin conexión'
          }.`,
        );
      } else {
        if (
          remoteVerification.remoteWriteEnabled === true ||
          remoteVerification.remoteOperationalMode === 'contingency'
        ) {
          blockingReasons.push(
            'Heroku sigue con escrituras de contingencia activas. Primero cierra el período de escritura en Heroku (return-heroku-to-query) y descarga el último lote.',
          );
        }
        if (!remoteVerification.allContingencyEventsApplied) {
          blockingReasons.push(
            `Faltan eventos de contingencia por aplicar en local (aplicado hasta seq ${remoteVerification.localAppliedRemoteSequence} de ${remoteVerification.remoteHighestSequence}). Ejecuta la descarga desde Heroku nuevamente.`,
          );
        }
      }
    }

    return {
      businessDate,
      localOperationalMode: authoritySnap.operationalMode,
      localGeneration: authoritySnap.generation,
      pendingReconciliationCount,
      duplicateActiveTables,
      duplicateInvoiceNumbers,
      correlativoWatermarkAdjustments,
      commercialSummary: {
        openOrdersCount: activeOrders.length,
        occupiedTablesCount,
        openShiftsCount,
        todayPaidOrdersCount: todayPaidOrders.length,
        todayCancelledOrdersCount,
        todayTotalBilledNio: Number(todayTotalBilledNio.toFixed(2)),
        todayPaymentsByCurrency: [...currencyBuckets.values()],
      },
      remoteVerification,
      readyToReopenLocal: blockingReasons.length === 0,
      blockingReasons,
      suggestedNextLocalGeneration: maxSeenGeneration + 1,
      verifiedAt: now.toISOString(),
    };
  }

  /**
   * Fase 6: Corte coordinado para reabrir la escritura comercial en el servidor local
   * bajo una nueva generación de autoridad y reanudar la sincronización hacia Heroku.
   */
  async reopenLocalAfterCutover(params: {
    actorUsername: string;
    reason: string;
    skipRemoteProbe?: boolean;
  }): Promise<{
    snapshot: WriteAuthoritySnapshotDto;
    verification: CutoverVerificationReportDto;
    requeuedLocalEventsCount: number;
    adjustedCorrelativosCount: number;
  }> {
    this.assertNotCloudOnly();
    const verification = await this.getCutoverVerification({
      skipRemoteProbe: params.skipRemoteProbe,
    });

    if (!verification.readyToReopenLocal) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CUTOVER_VERIFICATION_FAILED',
        blockingReasons: verification.blockingReasons,
        verification,
        message: `No se puede reabrir la escritura en el servidor local: ${verification.blockingReasons.join(' ')}`,
      });
    }

    const nextGeneration = verification.suggestedNextLocalGeneration;
    const localOriginId = this.syncConfig.getOriginId();

    const { adjustedCorrelativosCount, requeuedLocalEventsCount } =
      await this.prisma.$transaction(async (tx) => {
        // 1. Ajustar marcas de agua de correlativos si algún folio emitido superaba currentNumber
        let adjusted = 0;
        for (const adj of verification.correlativoWatermarkAdjustments) {
          const current = await tx.correlativo.findUnique({
            where: { id: adj.correlativoId },
          });
          if (current && current.currentNumber < adj.requiredNextNumber) {
            await tx.correlativo.update({
              where: { id: current.id },
              data: {
                currentNumber: adj.requiredNextNumber,
                status:
                  adj.requiredNextNumber > current.endNumber
                    ? CorrelativoStatus.AGOTADO
                    : current.status,
              },
            });
            adjusted += 1;
          }
        }

        // 2. Reencolar en la nueva generación los cambios locales previos conciliados como REQUEUE_LOCAL
        const itemsToRequeue = await tx.reconciliationItem.findMany({
          where: {
            status: 'RESOLVED_REQUEUE_LOCAL',
            originId: localOriginId,
          },
          orderBy: { sequenceNumber: 'asc' },
        });

        let requeued = 0;
        for (const item of itemsToRequeue) {
          await tx.syncOutboxEvent.create({
            data: {
              originId: localOriginId,
              generation: nextGeneration,
              schemaVersion: SYNC_CONTRACT_VERSION,
              entityType: item.entityType,
              entityId: item.entityId,
              operation: item.operation,
              entityVersionAt: new Date(),
              businessDate: item.businessDate,
              payload: item.localPayload as Prisma.InputJsonValue,
              status: SyncOutboxStatus.PENDING,
            },
          });
          await tx.reconciliationItem.update({
            where: { id: item.id },
            data: { status: 'RESOLVED_REQUEUED_DONE' },
          });
          requeued += 1;
        }

        return {
          adjustedCorrelativosCount: adjusted,
          requeuedLocalEventsCount: requeued,
        };
      });

    const snapshot = await this.writeAuthority.reopenLocalWriteAuthority({
      actorUsername: params.actorUsername,
      reason: params.reason,
      nextGeneration,
      priorOriginId: verification.remoteVerification.remoteOriginId,
      priorGeneration: verification.remoteVerification.remoteGeneration,
      priorContiguousSequence:
        verification.remoteVerification.localAppliedRemoteSequence,
      details: {
        businessDate: verification.businessDate,
        commercialSummary: verification.commercialSummary,
        requeuedLocalEventsCount,
        adjustedCorrelativosCount,
      },
    });

    // Reanudar envío normal del servidor local hacia Heroku si está configurado
    if (this.syncSender && this.syncConfig.isSenderEnabled()) {
      await this.syncSender.flushPendingBatches().catch((err) => {
        this.logger.warn(
          `Reapertura local completada; el primer envío de sincronización quedará en reintento automático: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }

    return {
      snapshot,
      verification,
      requeuedLocalEventsCount,
      adjustedCorrelativosCount,
    };
  }

  /** El regreso desde «Solo nube» trae todos los datos y tiene su propio recorrido. */
  private assertNotCloudOnly(): void {
    if (this.syncConfig.isCloudOnly?.()) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CLOUD_ONLY_ACTIVE',
        message:
          'El negocio trabaja solo con la nube. Usa «Local y nube» en Configurar servidores para volver a vender aquí.',
      });
    }
  }

  private async countPendingReconciliation(): Promise<number> {
    return this.prisma.reconciliationItem.count({
      where: { status: 'PENDING_REVIEW' },
    });
  }

  private mapReconciliationRow(row: {
    id: string;
    outboxEventId: string | null;
    originId: string;
    generation: number;
    sequenceNumber: bigint;
    entityType: string;
    entityId: string;
    operation: string;
    conflictCode: string;
    severity: string;
    status: string;
    businessDate: string;
    tableIds: Prisma.JsonValue | null;
    shiftId: string | null;
    invoiceNumber: string | null;
    paymentReferences: Prisma.JsonValue | null;
    summary: string;
    localPayload: Prisma.JsonValue;
    cloudSnapshot: Prisma.JsonValue | null;
    resolutionAction: string | null;
    resolutionNotes: string | null;
    resolvedBy: string | null;
    resolvedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }): ReconciliationItemDto {
    return {
      id: row.id,
      outboxEventId: row.outboxEventId,
      originId: row.originId,
      generation: row.generation,
      sequenceNumber: Number(row.sequenceNumber),
      entityType: row.entityType,
      entityId: row.entityId,
      operation: row.operation,
      conflictCode: row.conflictCode,
      severity: row.severity,
      status: row.status,
      businessDate: row.businessDate,
      tableIds: asStringArray(row.tableIds),
      shiftId: row.shiftId,
      invoiceNumber: row.invoiceNumber,
      paymentReferences: asStringArray(row.paymentReferences),
      summary: row.summary,
      localPayload: asRecord(row.localPayload),
      cloudSnapshot:
        row.cloudSnapshot && typeof row.cloudSnapshot === 'object'
          ? asRecord(row.cloudSnapshot)
          : null,
      resolutionAction: row.resolutionAction,
      resolutionNotes: row.resolutionNotes,
      resolvedBy: row.resolvedBy,
      resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}
