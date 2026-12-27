import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import {
  CashExpenseCategory,
  CertificadoStatus,
  CorrelativoStatus,
  CuponDiscountType,
  CuponManualStatus,
  DocumentType,
  HappyHourPromotionType,
  KitchenStatus,
  MesaEstado,
  OrderStatus,
  OrderType,
  PaymentMethod,
  Prisma,
  PromoActiveStatus,
  ShiftCloseType,
  ShiftStatus,
  SyncReceiptOutcome,
  WeekDay,
} from '@prisma/client';
import { PinHasherService } from '../../common/security/pin-hasher.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ReceiveSyncBatchDto,
  ReceiveSyncBatchResponseDto,
  SyncEventEnvelopeDto,
} from '../dto/sync-batch.dto';
import {
  NON_REPLICATED_APP_CONFIG_IDS,
  SYNC_CONTRACT_VERSION,
  type AccessRoleSyncPayloadV1,
  type AppConfigSyncPayloadV1,
  type CashExpenseSyncPayloadV1,
  type CategorySyncPayloadV1,
  type CorrelativoSyncPayloadV1,
  type CustomerSyncPayloadV1,
  type CustomerSyncSummaryV1,
  type KitchenSyncPayloadV1,
  type MesaSyncPayloadV1,
  type OrderDeleteSyncPayloadV1,
  type OrderSyncPayloadV1,
  type ProductSyncPayloadV1,
  type PromotionSyncPayloadV1,
  type ShiftSyncPayloadV1,
  type UserSyncPayloadV1,
} from '../entities/sync-payload.types';
import {
  advanceCheckpointWatermark,
  parsePendingGapState,
} from '../validators/sync-gap-detector';

function dec(value: string | number | null | undefined): Prisma.Decimal | null {
  if (value === null || value === undefined || value === '') return null;
  return new Prisma.Decimal(value);
}

function reqDec(
  value: string | number | null | undefined,
  field: string,
): Prisma.Decimal {
  if (value === null || value === undefined || value === '') {
    throw new BadRequestException(`Campo decimal requerido faltante: ${field}`);
  }
  return new Prisma.Decimal(value);
}

function optDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestException(`Fecha inválida en lote sync: ${value}`);
  }
  return parsed;
}

function reqDate(value: string | null | undefined, field: string): Date {
  const parsed = optDate(value);
  if (!parsed) {
    throw new BadRequestException(`Fecha requerida faltante: ${field}`);
  }
  return parsed;
}

function toJsonInput(
  value: unknown,
): Prisma.InputJsonValue | typeof Prisma.JsonNull | undefined {
  if (value === undefined) return undefined;
  if (value === null) return Prisma.JsonNull;
  return value as Prisma.InputJsonValue;
}

@Injectable()
export class SyncReceiverService {
  private readonly logger = new Logger(SyncReceiverService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly pinHasher?: PinHasherService,
  ) {}

  async receiveBatch(
    dto: ReceiveSyncBatchDto,
  ): Promise<ReceiveSyncBatchResponseDto> {
    if (dto.contractVersion !== SYNC_CONTRACT_VERSION) {
      throw new BadRequestException(
        `Versión de contrato no soportada: ${dto.contractVersion}`,
      );
    }

    const now = new Date();
    const lockKey = `sync:${dto.originId}:${dto.generation}`;

    return this.prisma.$transaction(
      async (tx) => {
        if (typeof tx.$queryRaw === 'function') {
          await tx.$queryRaw`
            SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))
          `;
        }

        const existingCheckpoint = await tx.syncOriginCheckpoint.findUnique({
          where: {
            originId_generation: {
              originId: dto.originId,
              generation: dto.generation,
            },
          },
        });

        if (dto.events.length === 0) {
          const cp = await tx.syncOriginCheckpoint.upsert({
            where: {
              originId_generation: {
                originId: dto.originId,
                generation: dto.generation,
              },
            },
            create: {
              originId: dto.originId,
              generation: dto.generation,
              lastHeartbeatAt: now,
            },
            update: {
              lastHeartbeatAt: now,
            },
          });
          const priorGapState = parsePendingGapState(cp.pendingGaps);
          const watermark = advanceCheckpointWatermark({
            contiguousSequence: Number(cp.contiguousSequence),
            highestSequenceSeen: Number(cp.highestSequenceSeen),
            priorState: priorGapState,
            incomingEvents: [],
            nowIso: now.toISOString(),
          });
          return {
            contractVersion: SYNC_CONTRACT_VERSION,
            originId: dto.originId,
            generation: dto.generation,
            confirmedEventIds: [],
            alreadyConfirmedIds: [],
            supersededEventIds: [],
            rejectedEvents: [],
            contiguousSequence: watermark.contiguousSequence,
            highestSequenceSeen: watermark.highestSequenceSeen,
            pendingGaps: watermark.visibleGaps,
            serverTimestamp: now.toISOString(),
          };
        }

        const sortedEvents = [...dto.events].sort(
          (a, b) => a.sequenceNumber - b.sequenceNumber,
        );
        const eventIds = sortedEvents.map((e) => e.eventId);
        const existingReceipts = await tx.syncReceipt.findMany({
          where: { eventId: { in: eventIds } },
          select: { eventId: true },
        });
        const receiptSet = new Set(existingReceipts.map((r) => r.eventId));

        const confirmedEventIds: string[] = [];
        const alreadyConfirmedIds: string[] = [];
        const supersededEventIds: string[] = [];
        const rejectedEvents: ReceiveSyncBatchResponseDto['rejectedEvents'] =
          [];
        const acceptedForWatermark: Array<{
          sequenceNumber: number;
          previousCommittedSequence?: number | null;
        }> = [];
        let appliedDelta = 0;
        let supersededDelta = 0;
        let latestEventTimestamp =
          existingCheckpoint?.lastEventTimestamp ?? null;

        for (const event of sortedEvents) {
          if (receiptSet.has(event.eventId)) {
            alreadyConfirmedIds.push(event.eventId);
            acceptedForWatermark.push({
              sequenceNumber: event.sequenceNumber,
              previousCommittedSequence: event.previousCommittedSequence,
            });
            continue;
          }

          try {
            const outcome = await this.processSingleEvent(
              tx,
              dto.originId,
              dto.generation,
              event,
            );
            confirmedEventIds.push(event.eventId);
            receiptSet.add(event.eventId);
            acceptedForWatermark.push({
              sequenceNumber: event.sequenceNumber,
              previousCommittedSequence: event.previousCommittedSequence,
            });

            const eventDate = new Date(event.entityVersionAt);
            if (
              !latestEventTimestamp ||
              eventDate.getTime() > latestEventTimestamp.getTime()
            ) {
              latestEventTimestamp = eventDate;
            }

            if (outcome === SyncReceiptOutcome.SUPERSEDED) {
              supersededEventIds.push(event.eventId);
              supersededDelta += 1;
            } else {
              appliedDelta += 1;
            }
          } catch (err: unknown) {
            const message = this.describeEventError(event.entityType, err);
            this.logger.error(
              `Evento inválido en lote sync [${dto.originId}@g${dto.generation} seq=${event.sequenceNumber} id=${event.eventId}]: ${message}`,
            );
            rejectedEvents.push({
              eventId: event.eventId,
              sequenceNumber: event.sequenceNumber,
              error: message,
            });
          }
        }

        const priorGapState = parsePendingGapState(
          existingCheckpoint?.pendingGaps,
        );
        const watermark = advanceCheckpointWatermark({
          contiguousSequence: Number(
            existingCheckpoint?.contiguousSequence ?? 0n,
          ),
          highestSequenceSeen: Number(
            existingCheckpoint?.highestSequenceSeen ?? 0n,
          ),
          priorState: priorGapState,
          incomingEvents: acceptedForWatermark,
          nowIso: now.toISOString(),
        });

        const lastError =
          rejectedEvents.length > 0
            ? `Evento seq=${rejectedEvents[0].sequenceNumber} (${rejectedEvents[0].eventId}): ${rejectedEvents[0].error}`
            : null;

        await tx.syncOriginCheckpoint.upsert({
          where: {
            originId_generation: {
              originId: dto.originId,
              generation: dto.generation,
            },
          },
          create: {
            originId: dto.originId,
            generation: dto.generation,
            contiguousSequence: BigInt(watermark.contiguousSequence),
            highestSequenceSeen: BigInt(watermark.highestSequenceSeen),
            appliedEventsCount: appliedDelta,
            supersededEventsCount: supersededDelta,
            lastEventTimestamp: latestEventTimestamp,
            lastBatchReceivedAt: now,
            lastHeartbeatAt: now,
            pendingGaps:
              watermark.nextState as unknown as Prisma.InputJsonValue,
            lastError,
            lastErrorAt: lastError ? now : null,
          },
          update: {
            contiguousSequence: BigInt(watermark.contiguousSequence),
            highestSequenceSeen: BigInt(watermark.highestSequenceSeen),
            appliedEventsCount: { increment: appliedDelta },
            supersededEventsCount: { increment: supersededDelta },
            lastEventTimestamp: latestEventTimestamp,
            lastBatchReceivedAt: now,
            lastHeartbeatAt: now,
            pendingGaps:
              watermark.nextState as unknown as Prisma.InputJsonValue,
            ...(lastError
              ? { lastError, lastErrorAt: now }
              : { lastError: null }),
          },
        });

        return {
          contractVersion: SYNC_CONTRACT_VERSION,
          originId: dto.originId,
          generation: dto.generation,
          confirmedEventIds,
          alreadyConfirmedIds,
          supersededEventIds,
          rejectedEvents,
          contiguousSequence: watermark.contiguousSequence,
          highestSequenceSeen: watermark.highestSequenceSeen,
          pendingGaps: watermark.visibleGaps,
          serverTimestamp: now.toISOString(),
        };
      },
      { timeout: 60_000 },
    );
  }

  // Los errores de Prisma pueden incluir los argumentos: credenciales de usuarios o datos de clientes.
  private describeEventError(entityType: string, err: unknown): string {
    const privateEntity =
      entityType === 'USER'
        ? 'usuario'
        : entityType === 'CUSTOMER'
          ? 'cliente'
          : null;
    if (privateEntity && !(err instanceof HttpException)) {
      const code =
        err instanceof Prisma.PrismaClientKnownRequestError
          ? ` (${err.code})`
          : '';
      return `No se pudo aplicar el ${privateEntity} en el servidor destino${code}.`;
    }
    return err instanceof Error ? err.message : 'Error aplicando evento';
  }

  private async shouldApplyEntityVersion(
    tx: Prisma.TransactionClient,
    params: {
      entityType: string;
      entityId: string;
      versionAt: Date;
      generation: number;
      sequenceNumber: bigint;
    },
  ): Promise<boolean> {
    const current = await tx.syncEntityVersion.findUnique({
      where: {
        entityType_entityId: {
          entityType: params.entityType,
          entityId: params.entityId,
        },
      },
    });
    if (!current) return true;

    const incomingMs = params.versionAt.getTime();
    const currentMs = current.versionAt.getTime();
    if (incomingMs > currentMs) return true;
    if (incomingMs < currentMs) return false;

    if (params.generation > current.generation) return true;
    if (params.generation < current.generation) return false;
    return params.sequenceNumber > current.sequenceNumber;
  }

  private async recordEntityVersion(
    tx: Prisma.TransactionClient,
    params: {
      entityType: string;
      entityId: string;
      versionAt: Date;
      originId: string;
      generation: number;
      sequenceNumber: bigint;
    },
  ): Promise<void> {
    await tx.syncEntityVersion.upsert({
      where: {
        entityType_entityId: {
          entityType: params.entityType,
          entityId: params.entityId,
        },
      },
      create: {
        entityType: params.entityType,
        entityId: params.entityId,
        versionAt: params.versionAt,
        originId: params.originId,
        generation: params.generation,
        sequenceNumber: params.sequenceNumber,
      },
      update: {
        versionAt: params.versionAt,
        originId: params.originId,
        generation: params.generation,
        sequenceNumber: params.sequenceNumber,
      },
    });
  }

  private async processSingleEvent(
    tx: Prisma.TransactionClient,
    originId: string,
    generation: number,
    event: SyncEventEnvelopeDto,
  ): Promise<SyncReceiptOutcome> {
    if (event.schemaVersion !== SYNC_CONTRACT_VERSION) {
      throw new BadRequestException(
        `schemaVersion inválido (${event.schemaVersion})`,
      );
    }
    const versionAt = reqDate(event.entityVersionAt, 'entityVersionAt');
    const seqBig = BigInt(event.sequenceNumber);

    // SAVEPOINT por evento para que un cambio inválido no aborte los previos válidos del lote
    const savepointName = `sp_sync_${event.sequenceNumber}`;
    const canUseSavepoints = typeof tx.$executeRawUnsafe === 'function';
    if (canUseSavepoints) {
      await tx.$executeRawUnsafe(`SAVEPOINT "${savepointName}"`);
    }

    try {
      const shouldApply = await this.shouldApplyEntityVersion(tx, {
        entityType: event.entityType,
        entityId: event.entityId,
        versionAt,
        generation,
        sequenceNumber: seqBig,
      });

      let outcome: SyncReceiptOutcome = SyncReceiptOutcome.SUPERSEDED;
      if (shouldApply) {
        switch (event.entityType) {
          case 'CORRELATIVO':
            if (event.operation === 'DELETE') {
              // Un rango con facturas nunca se borra: ellas dependen de él.
              await tx.correlativo.deleteMany({
                where: { id: event.entityId, invoiceOrders: { none: {} } },
              });
              await this.recordEntityVersion(tx, {
                entityType: 'CORRELATIVO',
                entityId: event.entityId,
                versionAt,
                originId,
                generation,
                sequenceNumber: seqBig,
              });
            } else {
              await this.applyCorrelativo(
                tx,
                event.payload as unknown as CorrelativoSyncPayloadV1,
                { originId, generation, sequenceNumber: seqBig, versionAt },
              );
            }
            break;
          case 'SHIFT':
            await this.applyShift(
              tx,
              event.payload as unknown as ShiftSyncPayloadV1,
              { originId, generation, sequenceNumber: seqBig, versionAt },
            );
            break;
          case 'CASH_EXPENSE':
            await this.applyCashExpense(
              tx,
              event.payload as unknown as CashExpenseSyncPayloadV1,
              { originId, generation, sequenceNumber: seqBig, versionAt },
            );
            break;
          case 'KITCHEN':
            await this.applyKitchen(
              tx,
              event.operation,
              event.payload as unknown as KitchenSyncPayloadV1,
              { originId, generation, sequenceNumber: seqBig, versionAt },
            );
            break;
          case 'CATEGORY':
            await this.applyCategory(
              tx,
              event.payload as unknown as CategorySyncPayloadV1,
              { originId, generation, sequenceNumber: seqBig, versionAt },
            );
            break;
          case 'PRODUCT':
            await this.applyProduct(
              tx,
              event.payload as unknown as ProductSyncPayloadV1,
              { originId, generation, sequenceNumber: seqBig, versionAt },
            );
            break;
          case 'MESA':
            await this.applyMesa(
              tx,
              event.operation,
              event.payload as unknown as MesaSyncPayloadV1,
              { originId, generation, sequenceNumber: seqBig, versionAt },
            );
            break;
          case 'APP_CONFIG':
            await this.applyAppConfig(
              tx,
              event.payload as unknown as AppConfigSyncPayloadV1,
              { originId, generation, sequenceNumber: seqBig, versionAt },
            );
            break;
          case 'PROMOTION':
            await this.applyPromotion(
              tx,
              event.entityId,
              event.payload as unknown as PromotionSyncPayloadV1,
              { originId, generation, sequenceNumber: seqBig, versionAt },
            );
            break;
          case 'ACCESS_ROLE':
            await this.applyAccessRole(
              tx,
              event.operation,
              event.payload as unknown as AccessRoleSyncPayloadV1,
              { originId, generation, sequenceNumber: seqBig, versionAt },
            );
            break;
          case 'USER':
            await this.applyUser(
              tx,
              event.operation,
              event.payload as unknown as UserSyncPayloadV1,
              { originId, generation, sequenceNumber: seqBig, versionAt },
            );
            break;
          case 'CUSTOMER':
            await this.applyCustomer(
              tx,
              event.operation,
              event.payload as unknown as CustomerSyncPayloadV1,
              { originId, generation, sequenceNumber: seqBig, versionAt },
            );
            break;
          case 'ORDER':
            if (
              event.operation === 'DELETE' ||
              (event.payload as unknown as OrderDeleteSyncPayloadV1)?.deleted ===
                true
            ) {
              await tx.order.deleteMany({ where: { id: event.entityId } });
            } else {
              await this.applyOrder(
                tx,
                event.payload as unknown as OrderSyncPayloadV1,
                { originId, generation, sequenceNumber: seqBig },
              );
            }
            await this.recordEntityVersion(tx, {
              entityType: 'ORDER',
              entityId: event.entityId,
              versionAt,
              originId,
              generation,
              sequenceNumber: seqBig,
            });
            break;
        }
        outcome = SyncReceiptOutcome.APPLIED;
      }

      await tx.syncReceipt.create({
        data: {
          eventId: event.eventId,
          originId,
          generation,
          sequenceNumber: seqBig,
          entityType: event.entityType,
          entityId: event.entityId,
          entityVersionAt: versionAt,
          outcome,
        },
      });

      if (canUseSavepoints) {
        await tx.$executeRawUnsafe(`RELEASE SAVEPOINT "${savepointName}"`);
      }
      return outcome;
    } catch (error) {
      if (canUseSavepoints) {
        await tx.$executeRawUnsafe(
          `ROLLBACK TO SAVEPOINT "${savepointName}"`,
        );
        await tx.$executeRawUnsafe(`RELEASE SAVEPOINT "${savepointName}"`);
      }
      throw error;
    }
  }

  private async resolveExistingUserIds(
    tx: Prisma.TransactionClient,
    candidateIds: Array<string | null | undefined>,
  ): Promise<Set<string>> {
    const unique = [
      ...new Set(candidateIds.filter((id): id is string => Boolean(id))),
    ];
    if (!unique.length || typeof tx.user?.findMany !== 'function') {
      return new Set();
    }
    const found = await tx.user.findMany({
      where: { id: { in: unique } },
      select: { id: true },
    });
    return new Set(found.map((u) => u.id));
  }

  private async applyCorrelativo(
    tx: Prisma.TransactionClient,
    payload: CorrelativoSyncPayloadV1,
    meta?: {
      originId: string;
      generation: number;
      sequenceNumber: bigint;
      versionAt: Date;
    },
  ): Promise<void> {
    if (!payload?.id) {
      throw new BadRequestException('Correlativo sin identificador.');
    }
    const createdAt = reqDate(payload.createdAt, 'correlativo.createdAt');
    const issueDate = reqDate(payload.issueDate, 'correlativo.issueDate');
    const expirationDate = reqDate(
      payload.expirationDate,
      'correlativo.expirationDate',
    );
    const docType = (payload.documentType || 'FACTURA') as DocumentType;
    let targetStatus = (payload.status || 'ACTIVO') as CorrelativoStatus;

    // Respetar índice único parcial Correlativo_one_active_per_document_type_idx
    if (targetStatus === CorrelativoStatus.ACTIVO) {
      const otherActive = await tx.correlativo.findFirst({
        where: {
          documentType: docType,
          status: CorrelativoStatus.ACTIVO,
          id: { not: payload.id },
        },
        select: { id: true, createdAt: true },
      });
      if (otherActive) {
        if (createdAt.getTime() >= otherActive.createdAt.getTime()) {
          await tx.correlativo.update({
            where: { id: otherActive.id },
            data: { status: CorrelativoStatus.VENCIDO },
          });
        } else {
          targetStatus = CorrelativoStatus.VENCIDO;
        }
      }
    }

    const existing = await tx.correlativo.findUnique({
      where: { id: payload.id },
      select: { currentNumber: true },
    });
    const nextCurrentNumber = existing
      ? Math.max(existing.currentNumber, payload.currentNumber)
      : payload.currentNumber;

    await tx.correlativo.upsert({
      where: { id: payload.id },
      create: {
        id: payload.id,
        documentType: docType,
        resolutionNumber: payload.resolutionNumber,
        prefix: payload.prefix ?? '',
        startNumber: payload.startNumber,
        endNumber: payload.endNumber,
        currentNumber: nextCurrentNumber,
        issueDate,
        expirationDate,
        status: targetStatus,
        createdAt,
      },
      update: {
        documentType: docType,
        resolutionNumber: payload.resolutionNumber,
        prefix: payload.prefix ?? '',
        startNumber: payload.startNumber,
        endNumber: payload.endNumber,
        currentNumber: nextCurrentNumber,
        issueDate,
        expirationDate,
        status: targetStatus,
      },
    });

    if (meta) {
      await this.recordEntityVersion(tx, {
        entityType: 'CORRELATIVO',
        entityId: payload.id,
        versionAt: meta.versionAt,
        originId: meta.originId,
        generation: meta.generation,
        sequenceNumber: meta.sequenceNumber,
      });
    }
  }

  private async applyShift(
    tx: Prisma.TransactionClient,
    payload: ShiftSyncPayloadV1,
    meta?: {
      originId: string;
      generation: number;
      sequenceNumber: bigint;
      versionAt: Date;
    },
  ): Promise<void> {
    if (!payload?.id) {
      throw new BadRequestException('Shift sin identificador.');
    }
    const shiftVersionAt =
      meta?.versionAt ?? reqDate(payload.updatedAt, 'shift.updatedAt');
    if (meta) {
      const canApply = await this.shouldApplyEntityVersion(tx, {
        entityType: 'SHIFT',
        entityId: payload.id,
        versionAt: shiftVersionAt,
        generation: meta.generation,
        sequenceNumber: meta.sequenceNumber,
      });
      if (!canApply) return;
    }

    const validUsers = await this.resolveExistingUserIds(tx, [
      payload.cashierId,
      payload.authorizedById,
    ]);
    const startTime = reqDate(payload.startTime, 'shift.startTime');
    const updatedAt = reqDate(payload.updatedAt, 'shift.updatedAt');
    const createdAt = reqDate(payload.createdAt, 'shift.createdAt');
    let endTime = optDate(payload.endTime);
    let targetStatus = (payload.status || 'OPEN') as ShiftStatus;
    let targetCloseType = payload.closeType
      ? (payload.closeType as ShiftCloseType)
      : null;

    // Respetar índice único parcial Shift_only_one_open_idx
    if (targetStatus === ShiftStatus.OPEN) {
      const otherOpen = await tx.shift.findFirst({
        where: {
          status: ShiftStatus.OPEN,
          id: { not: payload.id },
        },
        select: { id: true, startTime: true },
      });
      if (otherOpen) {
        if (startTime.getTime() >= otherOpen.startTime.getTime()) {
          await tx.shift.update({
            where: { id: otherOpen.id },
            data: {
              status: ShiftStatus.CLOSED,
              endTime: startTime,
              closeType: ShiftCloseType.HANDOVER,
            },
          });
        } else {
          targetStatus = ShiftStatus.CLOSED;
          endTime = endTime ?? updatedAt;
          targetCloseType = targetCloseType ?? ShiftCloseType.HANDOVER;
        }
      }
    }

    const commonData = {
      startTime,
      endTime,
      openingAmount: reqDec(payload.openingAmount, 'shift.openingAmount'),
      closingAmount: dec(payload.closingAmount),
      cashSales: reqDec(payload.cashSales ?? '0', 'shift.cashSales'),
      cardSales: reqDec(payload.cardSales ?? '0', 'shift.cardSales'),
      appSales: reqDec(payload.appSales ?? '0', 'shift.appSales'),
      totalSales: reqDec(payload.totalSales ?? '0', 'shift.totalSales'),
      expectedCash: dec(payload.expectedCash),
      totalExpensesSnapshot: dec(payload.totalExpensesSnapshot),
      cashDifference: dec(payload.cashDifference),
      declaredCardAmount: dec(payload.declaredCardAmount),
      cardDifference: dec(payload.cardDifference),
      declaredAppAmount: dec(payload.declaredAppAmount),
      appDifference: dec(payload.appDifference),
      totalDeclaredAmount: dec(payload.totalDeclaredAmount),
      totalDifference: dec(payload.totalDifference),
      discrepancyReason: payload.discrepancyReason,
      authorizedById:
        payload.authorizedById && validUsers.has(payload.authorizedById)
          ? payload.authorizedById
          : null,
      authorizedBySnapshotName: payload.authorizedBySnapshotName,
      authorizedByRole: payload.authorizedByRole,
      denominationBreakdown: toJsonInput(payload.denominationBreakdown),
      paymentBreakdown: toJsonInput(payload.paymentBreakdown),
      totalPaymentCommission: dec(payload.totalPaymentCommission),
      netSales: dec(payload.netSales),
      status: targetStatus,
      closeType: targetCloseType,
      notes: payload.notes,
      cashierId:
        payload.cashierId && validUsers.has(payload.cashierId)
          ? payload.cashierId
          : null,
      cashRegisterSnapshotName: payload.cashRegisterSnapshotName,
      cashierSnapshotName: payload.cashierSnapshotName || 'Caja',
      updatedAt,
    };

    await tx.shift.upsert({
      where: { id: payload.id },
      create: {
        id: payload.id,
        createdAt,
        ...commonData,
      },
      update: commonData,
    });

    if (meta) {
      await this.recordEntityVersion(tx, {
        entityType: 'SHIFT',
        entityId: payload.id,
        versionAt: shiftVersionAt,
        originId: meta.originId,
        generation: meta.generation,
        sequenceNumber: meta.sequenceNumber,
      });
    }
  }

  private async applyCashExpense(
    tx: Prisma.TransactionClient,
    payload: CashExpenseSyncPayloadV1,
    meta: {
      originId: string;
      generation: number;
      sequenceNumber: bigint;
      versionAt: Date;
    },
  ): Promise<void> {
    if (!payload?.id || !payload?.shiftId) {
      throw new BadRequestException('CashExpense incompleto.');
    }

    const existingShift = await tx.shift.findUnique({
      where: { id: payload.shiftId },
      select: { id: true },
    });
    if (!existingShift) {
      if (!payload.shiftSnapshot) {
        throw new BadRequestException(
          `El turno ${payload.shiftId} del gasto ${payload.id} aún no existe en destino.`,
        );
      }
      await this.applyShift(tx, payload.shiftSnapshot);
    }

    const validUsers = await this.resolveExistingUserIds(tx, [
      payload.cashierId,
    ]);
    const createdAt = reqDate(payload.createdAt, 'cashExpense.createdAt');
    const updatedAt = reqDate(payload.updatedAt, 'cashExpense.updatedAt');
    const category = (payload.category || 'OTROS') as CashExpenseCategory;

    await tx.cashExpense.upsert({
      where: { id: payload.id },
      create: {
        id: payload.id,
        shiftId: payload.shiftId,
        amount: reqDec(payload.amount, 'cashExpense.amount'),
        category,
        reason: payload.reason,
        voucherNumber: payload.voucherNumber,
        notes: payload.notes,
        cashierId:
          payload.cashierId && validUsers.has(payload.cashierId)
            ? payload.cashierId
            : null,
        cashierSnapshotName: payload.cashierSnapshotName || 'Caja',
        createdAt,
        updatedAt,
      },
      update: {
        shiftId: payload.shiftId,
        amount: reqDec(payload.amount, 'cashExpense.amount'),
        category,
        reason: payload.reason,
        voucherNumber: payload.voucherNumber,
        notes: payload.notes,
        cashierId:
          payload.cashierId && validUsers.has(payload.cashierId)
            ? payload.cashierId
            : null,
        cashierSnapshotName: payload.cashierSnapshotName || 'Caja',
        updatedAt,
      },
    });

    await this.recordEntityVersion(tx, {
      entityType: 'CASH_EXPENSE',
      entityId: payload.id,
      versionAt: meta.versionAt,
      originId: meta.originId,
      generation: meta.generation,
      sequenceNumber: meta.sequenceNumber,
    });
  }

  private async ensureCustomerSnapshot(
    tx: Prisma.TransactionClient,
    snapshot?: CustomerSyncSummaryV1 | null,
  ): Promise<string | null> {
    if (!snapshot?.id) return null;
    const existing = await tx.customer.findUnique({
      where: { id: snapshot.id },
      select: { id: true },
    });
    if (existing) return existing.id;

    await tx.customer.create({
      data: {
        id: snapshot.id,
        name: snapshot.name,
        phone: snapshot.phone,
        createdAt: reqDate(snapshot.createdAt, 'customer.createdAt'),
        updatedAt: reqDate(snapshot.updatedAt, 'customer.updatedAt'),
      },
    });
    return snapshot.id;
  }

  private async applyOrder(
    tx: Prisma.TransactionClient,
    payload: OrderSyncPayloadV1,
    meta: {
      originId: string;
      generation: number;
      sequenceNumber: bigint;
    },
  ): Promise<void> {
    if (!payload?.id) {
      throw new BadRequestException('Order sin identificador.');
    }

    if (payload.invoiceNumber) {
      const duplicateInvoice = await tx.order.findFirst({
        where: {
          invoiceNumber: payload.invoiceNumber,
          id: { not: payload.id },
        },
        select: { id: true },
      });
      if (duplicateInvoice) {
        throw new BadRequestException(
          `Colisión de número de factura ${payload.invoiceNumber} entre orden ${payload.id} y ${duplicateInvoice.id}.`,
        );
      }
    }

    // Asegurar anclas relacionales embebidas (Shift, Correlativo, Customer)
    let shiftId: string | null = null;
    if (payload.shiftId) {
      const foundShift = await tx.shift.findUnique({
        where: { id: payload.shiftId },
        select: { id: true },
      });
      if (foundShift) {
        shiftId = foundShift.id;
      } else if (payload.shiftSnapshot) {
        await this.applyShift(tx, payload.shiftSnapshot, {
          ...meta,
          versionAt: reqDate(
            payload.shiftSnapshot.updatedAt,
            'shiftSnapshot.updatedAt',
          ),
        });
        shiftId = payload.shiftSnapshot.id;
      }
    }

    let invoiceCorrelativoId: string | null = null;
    if (payload.invoiceCorrelativoId) {
      const foundCorrelativo = await tx.correlativo.findUnique({
        where: { id: payload.invoiceCorrelativoId },
        select: { id: true },
      });
      if (foundCorrelativo) {
        invoiceCorrelativoId = foundCorrelativo.id;
      } else if (payload.correlativoSnapshot) {
        await this.applyCorrelativo(tx, payload.correlativoSnapshot);
        invoiceCorrelativoId = payload.correlativoSnapshot.id;
      }
    }

    let customerId: string | null = null;
    if (payload.customerId) {
      const foundCustomer = await tx.customer.findUnique({
        where: { id: payload.customerId },
        select: { id: true },
      });
      if (foundCustomer) {
        customerId = foundCustomer.id;
      } else if (payload.customerSnapshot) {
        customerId = await this.ensureCustomerSnapshot(
          tx,
          payload.customerSnapshot,
        );
      }
    }

    let parentOrderId: string | null = null;
    if (payload.parentOrderId) {
      const foundParent = await tx.order.findUnique({
        where: { id: payload.parentOrderId },
        select: { id: true },
      });
      parentOrderId = foundParent?.id ?? null;
    }

    // Resolver FKs opcionales para no fallar cuando la réplica de consulta aún no tiene usuarios/catálogo/mesas
    const validUsers = await this.resolveExistingUserIds(tx, [
      payload.cashierId,
      payload.waiterId,
      payload.driverId,
      payload.cancelledById,
      ...(payload.payments ?? []).map((p) => p.cashierId),
    ]);

    const productIds = [
      ...new Set(
        (payload.items ?? [])
          .map((i) => i.productId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const validProducts =
      productIds.length > 0 && typeof tx.product?.findMany === 'function'
        ? new Set(
            (
              await tx.product.findMany({
                where: { id: { in: productIds } },
                select: { id: true },
              })
            ).map((p) => p.id),
          )
        : new Set<string>();

    const kitchenIds = [
      ...new Set(
        (payload.items ?? [])
          .map((i) => i.kitchenId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const validKitchens =
      kitchenIds.length > 0 && typeof tx.kitchen?.findMany === 'function'
        ? new Set(
            (
              await tx.kitchen.findMany({
                where: { id: { in: kitchenIds } },
                select: { id: true },
              })
            ).map((k) => k.id),
          )
        : new Set<string>();

    const tableIds = [...new Set((payload.linkedTableIds ?? []).filter(Boolean))];
    const validTables =
      tableIds.length > 0 && typeof tx.mesa?.findMany === 'function'
        ? new Set(
            (
              await tx.mesa.findMany({
                where: { id: { in: tableIds } },
                select: { id: true },
              })
            ).map((m) => m.id),
          )
        : new Set<string>();

    let cuponId: number | null = null;
    if (payload.cuponCode && typeof tx.cupon?.findUnique === 'function') {
      const cupon = await tx.cupon.findUnique({
        where: { code: payload.cuponCode },
        select: { id: true },
      });
      cuponId = cupon?.id ?? null;
    }

    let discountId: number | null = null;
    if (
      payload.discountSyncId &&
      typeof tx.discountPromotion?.findUnique === 'function'
    ) {
      const discount = await tx.discountPromotion.findUnique({
        where: { syncId: payload.discountSyncId },
        select: { id: true },
      });
      discountId = discount?.id ?? null;
    }

    let happyHourId: number | null = null;
    if (
      payload.happyHourSyncId &&
      typeof tx.happyHourPromotion?.findUnique === 'function'
    ) {
      const hh = await tx.happyHourPromotion.findUnique({
        where: { syncId: payload.happyHourSyncId },
        select: { id: true },
      });
      happyHourId = hh?.id ?? null;
    }

    const orderCommon = {
      subTotal: dec(payload.subTotal),
      discountAmount: dec(payload.discountAmount),
      taxAmount: dec(payload.taxAmount),
      total: reqDec(payload.total, 'order.total'),
      status: payload.status as OrderStatus,
      timestamp: reqDate(payload.timestamp, 'order.timestamp'),
      updatedAt: reqDate(payload.updatedAt, 'order.updatedAt'),
      paidAt: optDate(payload.paidAt),
      orderType: payload.orderType ? (payload.orderType as OrderType) : null,
      isSentToKitchen: Boolean(payload.isSentToKitchen),
      customerTendered: dec(payload.customerTendered),
      deliveryChange: dec(payload.deliveryChange),
      kitchenReadyAt: optDate(payload.kitchenReadyAt),
      deliveryStartedAt: optDate(payload.deliveryStartedAt),
      deliveredAt: optDate(payload.deliveredAt),
      deliverySlaAlertedAt: optDate(payload.deliverySlaAlertedAt),
      cashierId:
        payload.cashierId && validUsers.has(payload.cashierId)
          ? payload.cashierId
          : null,
      cashierSnapshotName: payload.cashierSnapshotName,
      waiterId:
        payload.waiterId && validUsers.has(payload.waiterId)
          ? payload.waiterId
          : null,
      waiterSnapshotName: payload.waiterSnapshotName,
      driverId:
        payload.driverId && validUsers.has(payload.driverId)
          ? payload.driverId
          : null,
      customerId,
      customerSnapshotName: payload.customerSnapshotName,
      customerPhoneSnapshot: payload.customerPhoneSnapshot,
      customerRucSnapshot: payload.customerRucSnapshot,
      customerAddress: payload.customerAddress,
      shiftId,
      parentOrderId,
      splitAccountName: payload.splitAccountName,
      splitMode: payload.splitMode,
      couponConsumptionRecorded: Boolean(payload.couponConsumptionRecorded),
      pendingCertificateSerials: toJsonInput(payload.pendingCertificateSerials),
      cuponId,
      discountId,
      happyHourId,
      invoiceCorrelativoId,
      invoiceDocumentType: payload.invoiceDocumentType
        ? (payload.invoiceDocumentType as DocumentType)
        : null,
      invoiceResolutionNumber: payload.invoiceResolutionNumber,
      invoicePrefix: payload.invoicePrefix,
      invoiceIssuedNumber: payload.invoiceIssuedNumber,
      invoiceNumber: payload.invoiceNumber,
      invoiceIssuedAt: optDate(payload.invoiceIssuedAt),
      cancelReason: payload.cancelReason,
      cancellationReasonId: payload.cancellationReasonId,
      cancellationReasonLabel: payload.cancellationReasonLabel,
      cancellationCategory: payload.cancellationCategory,
      cancellationCountsAsWaste: Boolean(payload.cancellationCountsAsWaste),
      cancellationWasPrepared: Boolean(payload.cancellationWasPrepared),
      cancellationRequiresSupervisor: Boolean(
        payload.cancellationRequiresSupervisor,
      ),
      cancellationLossAmount: dec(payload.cancellationLossAmount),
      cancelledAt: optDate(payload.cancelledAt),
      cancelledById:
        payload.cancelledById && validUsers.has(payload.cancelledById)
          ? payload.cancelledById
          : null,
    };

    await tx.order.upsert({
      where: { id: payload.id },
      create: {
        id: payload.id,
        createdAt: reqDate(payload.createdAt, 'order.createdAt'),
        ...orderCommon,
      },
      update: orderCommon,
    });

    // Sincronizar OrderItem y OrderItemExtra por syncId estable
    const incomingItems = payload.items ?? [];
    const incomingItemSyncIds = incomingItems.map((i) => i.syncId);
    await tx.orderItem.deleteMany({
      where: {
        orderId: payload.id,
        ...(incomingItemSyncIds.length > 0
          ? { syncId: { notIn: incomingItemSyncIds } }
          : {}),
      },
    });

    for (const item of incomingItems) {
      if (!item.syncId) {
        throw new BadRequestException(
          `OrderItem sin syncId en orden ${payload.id}`,
        );
      }
      const itemCommon = {
        orderId: payload.id,
        productId:
          item.productId && validProducts.has(item.productId)
            ? item.productId
            : null,
        name: item.name,
        price: reqDec(item.price, 'orderItem.price'),
        size: item.size,
        quantity: item.quantity,
        note: item.note,
        kitchenModifiers: toJsonInput(item.kitchenModifiers),
        giftQuantity: item.giftQuantity ?? 0,
        giftReason: item.giftReason,
        splitTransferredFromParent: item.splitTransferredFromParent,
        isSentToKitchen: Boolean(item.isSentToKitchen),
        sentAt: optDate(item.sentAt),
        kitchenStatus: item.kitchenStatus
          ? (item.kitchenStatus as KitchenStatus)
          : null,
        requiresPreparation: item.requiresPreparation !== false,
        kitchenId:
          item.kitchenId && validKitchens.has(item.kitchenId)
            ? item.kitchenId
            : null,
        isCombo: Boolean(item.isCombo),
        comboSelections: toJsonInput(item.comboSelections),
        updatedAt: reqDate(item.updatedAt, 'orderItem.updatedAt'),
      };

      const savedItem = await tx.orderItem.upsert({
        where: { syncId: item.syncId },
        create: {
          syncId: item.syncId,
          createdAt: reqDate(item.createdAt, 'orderItem.createdAt'),
          ...itemCommon,
        },
        update: itemCommon,
        select: { id: true },
      });

      const incomingExtras = item.extras ?? [];
      const incomingExtraSyncIds = incomingExtras.map((e) => e.syncId);
      await tx.orderItemExtra.deleteMany({
        where: {
          orderItemId: savedItem.id,
          ...(incomingExtraSyncIds.length > 0
            ? { syncId: { notIn: incomingExtraSyncIds } }
            : {}),
        },
      });
      for (const extra of incomingExtras) {
        await tx.orderItemExtra.upsert({
          where: { syncId: extra.syncId },
          create: {
            syncId: extra.syncId,
            orderItemId: savedItem.id,
            name: extra.name,
            price: reqDec(extra.price, 'orderItemExtra.price'),
          },
          update: {
            orderItemId: savedItem.id,
            name: extra.name,
            price: reqDec(extra.price, 'orderItemExtra.price'),
          },
        });
      }
    }

    // Sincronizar Payment por syncId estable
    const incomingPayments = payload.payments ?? [];
    const incomingPaymentSyncIds = incomingPayments.map((p) => p.syncId);
    await tx.payment.deleteMany({
      where: {
        orderId: payload.id,
        ...(incomingPaymentSyncIds.length > 0
          ? { syncId: { notIn: incomingPaymentSyncIds } }
          : {}),
      },
    });

    for (const payment of incomingPayments) {
      if (!payment.syncId) {
        throw new BadRequestException(
          `Payment sin syncId en orden ${payload.id}`,
        );
      }
      const paymentCommon = {
        orderId: payload.id,
        method: payment.method as PaymentMethod,
        amount: reqDec(payment.amount, 'payment.amount'),
        reference: payment.reference,
        methodConfigId: payment.methodConfigId,
        methodSnapshotName: payment.methodSnapshotName,
        methodType: payment.methodType,
        currency: payment.currency ?? 'NIO',
        originalAmount: dec(payment.originalAmount),
        exchangeRate: dec(payment.exchangeRate),
        commissionRate: dec(payment.commissionRate),
        commissionAmount: dec(payment.commissionAmount),
        cashierId:
          payment.cashierId && validUsers.has(payment.cashierId)
            ? payment.cashierId
            : null,
        cashierSnapshotName: payment.cashierSnapshotName,
        createdAt: reqDate(payment.createdAt, 'payment.createdAt'),
      };

      await tx.payment.upsert({
        where: { syncId: payment.syncId },
        create: {
          syncId: payment.syncId,
          ...paymentCommon,
        },
        update: paymentCommon,
      });
    }

    // Sincronizar OrderTable cuando las mesas existan en destino
    await tx.orderTable.deleteMany({ where: { orderId: payload.id } });
    const replicableTables = tableIds.filter((tid) => validTables.has(tid));
    if (replicableTables.length > 0) {
      await tx.orderTable.createMany({
        data: replicableTables.map((tableId) => ({
          orderId: payload.id,
          tableId,
        })),
      });
    }
  }

  private async applyKitchen(
    tx: Prisma.TransactionClient,
    operation: string,
    payload: KitchenSyncPayloadV1,
    meta: {
      originId: string;
      generation: number;
      sequenceNumber: bigint;
      versionAt: Date;
    },
  ): Promise<void> {
    if (!payload?.id) {
      throw new BadRequestException('Kitchen payload sin id');
    }
    if (operation === 'DELETE' || payload.deleted) {
      await tx.category.updateMany({
        where: { kitchenId: payload.id },
        data: { kitchenId: null },
      });
      await tx.orderItem.updateMany({
        where: { kitchenId: payload.id },
        data: { kitchenId: null },
      });
      await tx.kitchen.deleteMany({ where: { id: payload.id } });
    } else {
      const sameNameOther = await tx.kitchen.findFirst({
        where: { name: payload.name, id: { not: payload.id } },
        select: { id: true },
      });
      if (sameNameOther) {
        await tx.kitchen.update({
          where: { id: sameNameOther.id },
          data: { name: `${payload.name}__REPL_${sameNameOther.id.slice(0, 6)}` },
        });
      }
      const common = {
        name: payload.name,
        isActive: Boolean(payload.isActive),
        createdAt: reqDate(payload.createdAt, 'kitchen.createdAt'),
        updatedAt: reqDate(payload.updatedAt, 'kitchen.updatedAt'),
      };
      await tx.kitchen.upsert({
        where: { id: payload.id },
        create: { id: payload.id, ...common },
        update: common,
      });
    }
    await this.recordEntityVersion(tx, {
      entityType: 'KITCHEN',
      entityId: payload.id,
      ...meta,
    });
  }

  private async applyCategory(
    tx: Prisma.TransactionClient,
    payload: CategorySyncPayloadV1,
    meta: {
      originId: string;
      generation: number;
      sequenceNumber: bigint;
      versionAt: Date;
    },
  ): Promise<void> {
    if (!payload?.id || !payload.label) {
      throw new BadRequestException('Category payload inválido');
    }
    let resolvedKitchenId: string | null = null;
    if (payload.kitchenId) {
      const kitchenExists = await tx.kitchen.findUnique({
        where: { id: payload.kitchenId },
        select: { id: true },
      });
      resolvedKitchenId = kitchenExists ? payload.kitchenId : null;
    }

    const labelConflict = await tx.category.findFirst({
      where: { label: payload.label, id: { not: payload.id } },
      select: { id: true },
    });
    if (labelConflict) {
      await tx.category.update({
        where: { id: labelConflict.id },
        data: {
          label: `${payload.label}__REPL_${labelConflict.id.slice(0, 6)}`,
        },
      });
    }

    const common = {
      label: payload.label,
      icon: payload.icon,
      kitchenId: resolvedKitchenId,
      requiresPreparation: payload.requiresPreparation !== false,
      createdAt: reqDate(payload.createdAt, 'category.createdAt'),
      updatedAt: reqDate(payload.updatedAt, 'category.updatedAt'),
      deletedAt: optDate(payload.deletedAt),
    };
    await tx.category.upsert({
      where: { id: payload.id },
      create: { id: payload.id, ...common },
      update: common,
    });

    const incomingExtras = payload.extras ?? [];
    const incomingExtraIds = incomingExtras.map((e) => e.id);
    await tx.categoryExtra.deleteMany({
      where: {
        categoryId: payload.id,
        ...(incomingExtraIds.length > 0
          ? { id: { notIn: incomingExtraIds } }
          : {}),
      },
    });

    for (const extra of incomingExtras) {
      const nameConflict = await tx.categoryExtra.findFirst({
        where: {
          categoryId: payload.id,
          name: extra.name,
          id: { not: extra.id },
        },
        select: { id: true },
      });
      if (nameConflict) {
        await tx.categoryExtra.delete({ where: { id: nameConflict.id } });
      }
      const extraCommon = {
        categoryId: payload.id,
        name: extra.name,
        isActive: Boolean(extra.isActive),
        sortOrder: Number(extra.sortOrder ?? 0),
        createdAt: reqDate(extra.createdAt, 'extra.createdAt'),
        updatedAt: reqDate(extra.updatedAt, 'extra.updatedAt'),
      };
      await tx.categoryExtra.upsert({
        where: { id: extra.id },
        create: { id: extra.id, ...extraCommon },
        update: extraCommon,
      });

      await tx.categoryExtraPrice.deleteMany({ where: { extraId: extra.id } });
      if (extra.prices?.length) {
        await tx.categoryExtraPrice.createMany({
          data: extra.prices.map((p) => ({
            id: p.id,
            extraId: extra.id,
            size: p.size,
            price: reqDec(p.price, 'extraPrice.price'),
          })),
        });
      }
    }

    await this.recordEntityVersion(tx, {
      entityType: 'CATEGORY',
      entityId: payload.id,
      ...meta,
    });
  }

  private async applyProduct(
    tx: Prisma.TransactionClient,
    payload: ProductSyncPayloadV1,
    meta: {
      originId: string;
      generation: number;
      sequenceNumber: bigint;
      versionAt: Date;
    },
  ): Promise<void> {
    if (!payload?.id || !payload.categoryId || !payload.name) {
      throw new BadRequestException('Product payload inválido');
    }
    const categoryExists = await tx.category.findUnique({
      where: { id: payload.categoryId },
      select: { id: true },
    });
    if (!categoryExists) {
      throw new BadRequestException(
        `Categoría ${payload.categoryId} aún no existe para el producto ${payload.id}`,
      );
    }

    const nameConflict = await tx.product.findFirst({
      where: {
        categoryId: payload.categoryId,
        name: payload.name,
        id: { not: payload.id },
      },
      select: { id: true },
    });
    if (nameConflict) {
      await tx.product.update({
        where: { id: nameConflict.id },
        data: { name: `${payload.name}__REPL_${nameConflict.id.slice(0, 6)}` },
      });
    }

    const common = {
      categoryId: payload.categoryId,
      name: payload.name,
      description: payload.description,
      hasMultipleSizes: Boolean(payload.hasMultipleSizes),
      isCombo: Boolean(payload.isCombo),
      comboPrice: dec(payload.comboPrice),
      isActive: Boolean(payload.isActive),
      createdAt: reqDate(payload.createdAt, 'product.createdAt'),
      updatedAt: reqDate(payload.updatedAt, 'product.updatedAt'),
      deletedAt: optDate(payload.deletedAt),
    };
    await tx.product.upsert({
      where: { id: payload.id },
      create: { id: payload.id, ...common },
      update: common,
    });

    await tx.productPrice.deleteMany({ where: { productId: payload.id } });
    if (payload.prices?.length) {
      await tx.productPrice.createMany({
        data: payload.prices.map((p) => ({
          id: p.id,
          productId: payload.id,
          size: p.size,
          price: reqDec(p.price, 'productPrice.price'),
        })),
      });
    }

    await tx.comboGroup.deleteMany({ where: { productId: payload.id } });
    if (payload.comboGroups?.length) {
      const candidateItemIds = [
        ...new Set(
          payload.comboGroups.flatMap((g) =>
            (g.options ?? []).map((o) => o.itemProductId),
          ),
        ),
      ];
      const existingProducts = candidateItemIds.length
        ? await tx.product.findMany({
            where: { id: { in: candidateItemIds } },
            select: { id: true },
          })
        : [];
      const existingProductSet = new Set(existingProducts.map((p) => p.id));

      for (const group of payload.comboGroups) {
        await tx.comboGroup.create({
          data: {
            id: group.id,
            productId: payload.id,
            name: group.name,
            requiredCount: group.requiredCount,
            createdAt: reqDate(group.createdAt, 'comboGroup.createdAt'),
            updatedAt: reqDate(group.updatedAt, 'comboGroup.updatedAt'),
            options: {
              create: (group.options ?? [])
                .filter((opt) => existingProductSet.has(opt.itemProductId))
                .map((opt) => ({
                  id: opt.id,
                  itemProductId: opt.itemProductId,
                  size: opt.size,
                  extraPrice: reqDec(opt.extraPrice, 'comboOption.extraPrice'),
                  createdAt: reqDate(opt.createdAt, 'comboOption.createdAt'),
                  updatedAt: reqDate(opt.updatedAt, 'comboOption.updatedAt'),
                })),
            },
          },
        });
      }
    }

    await this.recordEntityVersion(tx, {
      entityType: 'PRODUCT',
      entityId: payload.id,
      ...meta,
    });
  }

  private async applyMesa(
    tx: Prisma.TransactionClient,
    operation: string,
    payload: MesaSyncPayloadV1,
    meta: {
      originId: string;
      generation: number;
      sequenceNumber: bigint;
      versionAt: Date;
    },
  ): Promise<void> {
    if (!payload?.id) {
      throw new BadRequestException('Mesa payload sin id');
    }
    if (operation === 'DELETE' || payload.deleted) {
      const linked = await tx.orderTable.count({
        where: { tableId: payload.id },
      });
      if (linked > 0) {
        await tx.mesa.updateMany({
          where: { id: payload.id },
          data: {
            isActive: false,
            estado: MesaEstado.DISPONIBLE,
            reservationName: null,
            reservationAmount: null,
            reservationTime: null,
            expirationTime: null,
          },
        });
      } else {
        await tx.mesa.deleteMany({ where: { id: payload.id } });
      }
    } else {
      const slotConflict = await tx.mesa.findFirst({
        where: {
          floor: payload.floor,
          number: payload.number,
          id: { not: payload.id },
        },
        select: { id: true },
      });
      if (slotConflict) {
        await tx.mesa.deleteMany({
          where: { id: slotConflict.id, linkedOrders: { none: {} } },
        });
      }
      const common = {
        floor: payload.floor,
        number: payload.number,
        estado: payload.estado as MesaEstado,
        isActive: Boolean(payload.isActive),
        reservationName: payload.reservationName,
        reservationAmount: dec(payload.reservationAmount),
        reservationTime: optDate(payload.reservationTime),
        expirationTime: optDate(payload.expirationTime),
        createdAt: reqDate(payload.createdAt, 'mesa.createdAt'),
        updatedAt: reqDate(payload.updatedAt, 'mesa.updatedAt'),
      };
      await tx.mesa.upsert({
        where: { id: payload.id },
        create: { id: payload.id, ...common },
        update: common,
      });
    }

    await this.recordEntityVersion(tx, {
      entityType: 'MESA',
      entityId: payload.id,
      ...meta,
    });
  }

  private async applyAppConfig(
    tx: Prisma.TransactionClient,
    payload: AppConfigSyncPayloadV1,
    meta: {
      originId: string;
      generation: number;
      sequenceNumber: bigint;
      versionAt: Date;
    },
  ): Promise<void> {
    if (!payload?.id) {
      throw new BadRequestException('AppConfig payload sin id');
    }
    if (!NON_REPLICATED_APP_CONFIG_IDS.has(payload.id)) {
      const jsonData = toJsonInput(payload.data) ?? {};
      await tx.appConfig.upsert({
        where: { id: payload.id },
        create: {
          id: payload.id,
          data: jsonData,
          createdAt: reqDate(payload.createdAt, 'appConfig.createdAt'),
          updatedAt: reqDate(payload.updatedAt, 'appConfig.updatedAt'),
        },
        update: {
          data: jsonData,
          updatedAt: reqDate(payload.updatedAt, 'appConfig.updatedAt'),
        },
      });
    }

    await this.recordEntityVersion(tx, {
      entityType: 'APP_CONFIG',
      entityId: payload.id,
      ...meta,
    });
  }

  private async applyPromotion(
    tx: Prisma.TransactionClient,
    entityId: string,
    payload: PromotionSyncPayloadV1,
    meta: {
      originId: string;
      generation: number;
      sequenceNumber: bigint;
      versionAt: Date;
    },
  ): Promise<void> {
    if (!payload?.kind || !payload.syncKey) {
      throw new BadRequestException('Promotion payload inválido');
    }

    const filterExistingProducts = async (ids?: string[]) => {
      if (!ids?.length) return [];
      const rows = await tx.product.findMany({
        where: { id: { in: ids } },
        select: { id: true },
      });
      return rows.map((r) => r.id);
    };
    const filterExistingCategories = async (ids?: string[]) => {
      if (!ids?.length) return [];
      const rows = await tx.category.findMany({
        where: { id: { in: ids } },
        select: { id: true },
      });
      return rows.map((r) => r.id);
    };

    if (payload.kind === 'DISCOUNT') {
      const validProducts = await filterExistingProducts(payload.productIds);
      const validCategories = await filterExistingCategories(
        payload.categoryIds,
      );
      const common = {
        name: payload.name ?? 'Descuento',
        discountType: payload.discountType as CuponDiscountType,
        discountValue: reqDec(payload.discountValue, 'discount.discountValue'),
        status: (payload.status ?? 'ACTIVO') as PromoActiveStatus,
        createdAt: reqDate(payload.createdAt, 'discount.createdAt'),
        updatedAt: reqDate(payload.updatedAt, 'discount.updatedAt'),
        deletedAt: optDate(payload.deletedAt),
      };
      const saved = await tx.discountPromotion.upsert({
        where: { syncId: payload.syncKey },
        create: { syncId: payload.syncKey, ...common },
        update: common,
      });
      await tx.discountProduct.deleteMany({ where: { discountId: saved.id } });
      if (validProducts.length > 0) {
        await tx.discountProduct.createMany({
          data: validProducts.map((productId) => ({
            discountId: saved.id,
            productId,
          })),
        });
      }
      await tx.discountCategory.deleteMany({ where: { discountId: saved.id } });
      if (validCategories.length > 0) {
        await tx.discountCategory.createMany({
          data: validCategories.map((categoryId) => ({
            discountId: saved.id,
            categoryId,
          })),
        });
      }
    } else if (payload.kind === 'HAPPY_HOUR') {
      const validProducts = await filterExistingProducts(payload.productIds);
      const validCategories = await filterExistingCategories(
        payload.categoryIds,
      );
      const common = {
        name: payload.name ?? 'Happy Hour',
        promotionType: payload.promotionType as HappyHourPromotionType,
        promotionValue: dec(payload.promotionValue),
        appliesTo: payload.appliesTo ?? null,
        status: (payload.status ?? 'ACTIVO') as PromoActiveStatus,
        startMinutes: Number(payload.startMinutes ?? 0),
        endMinutes: Number(payload.endMinutes ?? 0),
        daysOfWeek: (payload.daysOfWeek ?? []) as WeekDay[],
        createdAt: reqDate(payload.createdAt, 'happyHour.createdAt'),
        updatedAt: reqDate(payload.updatedAt, 'happyHour.updatedAt'),
        deletedAt: optDate(payload.deletedAt),
      };
      const saved = await tx.happyHourPromotion.upsert({
        where: { syncId: payload.syncKey },
        create: { syncId: payload.syncKey, ...common },
        update: common,
      });
      await tx.happyHourProduct.deleteMany({
        where: { happyHourId: saved.id },
      });
      if (validProducts.length > 0) {
        await tx.happyHourProduct.createMany({
          data: validProducts.map((productId) => ({
            happyHourId: saved.id,
            productId,
          })),
        });
      }
      await tx.happyHourCategory.deleteMany({
        where: { happyHourId: saved.id },
      });
      if (validCategories.length > 0) {
        await tx.happyHourCategory.createMany({
          data: validCategories.map((categoryId) => ({
            happyHourId: saved.id,
            categoryId,
          })),
        });
      }
    } else if (payload.kind === 'COUPON') {
      const code = payload.code ?? payload.syncKey;
      const common = {
        discountType: payload.discountType as CuponDiscountType,
        discountValue: reqDec(payload.discountValue, 'coupon.discountValue'),
        maxUses: Number(payload.maxUses ?? 0),
        currentUses: Number(payload.currentUses ?? 0),
        manualStatus: (payload.manualStatus ?? 'ACTIVO') as CuponManualStatus,
        expiresDate: optDate(payload.expiresDate),
        createdAt: reqDate(payload.createdAt, 'coupon.createdAt'),
        updatedAt: reqDate(payload.updatedAt, 'coupon.updatedAt'),
        deletedAt: optDate(payload.deletedAt),
      };
      await tx.cupon.upsert({
        where: { code },
        create: { code, ...common },
        update: common,
      });
    } else if (payload.kind === 'CERTIFICATE') {
      const serial = payload.serial ?? payload.syncKey;
      let resolvedRedeemedOrderId: string | null = null;
      if (payload.redeemedOrderId) {
        const ord = await tx.order.findUnique({
          where: { id: payload.redeemedOrderId },
          select: { id: true },
        });
        resolvedRedeemedOrderId = ord ? payload.redeemedOrderId : null;
      }
      const common = {
        origin: payload.origin ?? 'LOCAL',
        description: payload.description ?? null,
        status: (payload.certificateStatus ??
          'DISPONIBLE') as CertificadoStatus,
        amount: dec(payload.amount),
        issueDate: reqDate(payload.issueDate, 'certificate.issueDate'),
        redeemedAt: optDate(payload.redeemedAt),
        redeemedOrderId: resolvedRedeemedOrderId,
        createdAt: reqDate(payload.createdAt, 'certificate.createdAt'),
        updatedAt: reqDate(payload.updatedAt, 'certificate.updatedAt'),
        deletedAt: optDate(payload.deletedAt),
      };
      const saved = await tx.certificado.upsert({
        where: { serial },
        create: { serial, ...common },
        update: common,
      });
      await tx.certificadoItem.deleteMany({
        where: { certificadoId: saved.id },
      });
      const requestedProdIds = (payload.certificateItems ?? []).map(
        (it) => it.productId,
      );
      const validProdSet = new Set(
        await filterExistingProducts(requestedProdIds),
      );
      const validCertItems = (payload.certificateItems ?? []).filter((it) =>
        validProdSet.has(it.productId),
      );
      if (validCertItems.length > 0) {
        await tx.certificadoItem.createMany({
          data: validCertItems.map((it) => ({
            certificadoId: saved.id,
            productId: it.productId,
            quantity: it.quantity,
          })),
        });
      }
    }

    await this.recordEntityVersion(tx, {
      entityType: 'PROMOTION',
      entityId,
      ...meta,
    });
  }

  private async applyAccessRole(
    tx: Prisma.TransactionClient,
    operation: string,
    payload: AccessRoleSyncPayloadV1,
    meta: {
      originId: string;
      generation: number;
      sequenceNumber: bigint;
      versionAt: Date;
    },
  ): Promise<void> {
    if (!payload?.code) {
      throw new BadRequestException('AccessRole payload sin code');
    }
    const existing = await tx.accessRole.findUnique({
      where: { code: payload.code },
      include: {
        permissions: { select: { permission: { select: { code: true } } } },
        _count: { select: { users: true } },
      },
    });

    if (operation === 'DELETE' || payload.deleted) {
      if (existing?.isSystem) {
        throw new BadRequestException(
          `El rol del sistema "${payload.code}" no puede eliminarse.`,
        );
      }
      if (existing && existing._count.users > 0) {
        throw new BadRequestException(
          `El rol "${payload.code}" todavía tiene usuarios asignados en el destino.`,
        );
      }
      await tx.accessRole.deleteMany({ where: { code: payload.code } });
    } else {
      const permissionCodes = [...new Set(payload.permissionCodes ?? [])];
      const permissions = await tx.permission.findMany({
        where: { code: { in: permissionCodes } },
        select: { id: true, code: true },
      });
      if (permissions.length !== permissionCodes.length) {
        const known = new Set(permissions.map((item) => item.code));
        throw new BadRequestException(
          `El rol "${payload.code}" usa permisos que este servidor no conoce: ${permissionCodes
            .filter((code) => !known.has(code))
            .join(', ')}.`,
        );
      }
      const common = {
        name: payload.name,
        description: payload.description,
        baseRole: payload.baseRole,
        isSystem: Boolean(payload.isSystem),
        isActive: Boolean(payload.isActive),
      };
      const role = await tx.accessRole.upsert({
        where: { code: payload.code },
        create: { code: payload.code, ...common },
        update: common,
        select: { id: true },
      });

      const current = new Set(
        existing?.permissions.map((entry) => entry.permission.code) ?? [],
      );
      const permissionsChanged =
        current.size !== permissionCodes.length ||
        permissionCodes.some((code) => !current.has(code));
      if (permissionsChanged) {
        await tx.rolePermission.deleteMany({ where: { roleId: role.id } });
        await tx.rolePermission.createMany({
          data: permissions.map((item) => ({
            roleId: role.id,
            permissionId: item.id,
          })),
        });
      }
      if (
        existing &&
        (permissionsChanged || existing.isActive !== common.isActive)
      ) {
        await tx.user.updateMany({
          where: { accessRoleId: role.id },
          data: { tokenVersion: { increment: 1 } },
        });
      }
    }
    await this.recordEntityVersion(tx, {
      entityType: 'ACCESS_ROLE',
      entityId: payload.code,
      ...meta,
    });
  }

  private async applyCustomer(
    tx: Prisma.TransactionClient,
    operation: string,
    payload: CustomerSyncPayloadV1,
    meta: {
      originId: string;
      generation: number;
      sequenceNumber: bigint;
      versionAt: Date;
    },
  ): Promise<void> {
    if (!payload?.id) {
      throw new BadRequestException('Customer payload sin id');
    }
    const customerId = payload.id;
    if (operation === 'DELETE') {
      await tx.customer.deleteMany({ where: { id: customerId } });
    } else {
      const common = {
        name: payload.name,
        phone: payload.phone,
        createdAt: reqDate(payload.createdAt, 'customer.createdAt'),
        updatedAt: reqDate(payload.updatedAt, 'customer.updatedAt'),
      };
      await tx.customer.upsert({
        where: { id: customerId },
        create: { id: customerId, ...common },
        update: common,
      });
      await tx.customerPhone.deleteMany({ where: { customerId } });
      await tx.customerPhone.createMany({
        data: payload.phones.map((item) => ({
          id: item.id,
          customerId,
          phone: item.phone,
          isDefault: item.isDefault,
          lastUsed: reqDate(item.lastUsed, 'customerPhone.lastUsed'),
          createdAt: reqDate(item.createdAt, 'customerPhone.createdAt'),
        })),
      });
      await tx.customerAddress.deleteMany({ where: { customerId } });
      await tx.customerAddress.createMany({
        data: payload.addresses.map((item) => ({
          id: item.id,
          customerId,
          address: item.address,
          isDefault: item.isDefault,
          lastUsed: reqDate(item.lastUsed, 'customerAddress.lastUsed'),
          createdAt: reqDate(item.createdAt, 'customerAddress.createdAt'),
        })),
      });
    }
    await this.recordEntityVersion(tx, {
      entityType: 'CUSTOMER',
      entityId: customerId,
      ...meta,
    });
  }

  private async applyUser(
    tx: Prisma.TransactionClient,
    operation: string,
    payload: UserSyncPayloadV1,
    meta: {
      originId: string;
      generation: number;
      sequenceNumber: bigint;
      versionAt: Date;
    },
  ): Promise<void> {
    if (!payload?.id) {
      throw new BadRequestException('User payload sin id');
    }
    if (operation === 'DELETE' || payload.deleted) {
      await tx.user.deleteMany({ where: { id: payload.id } });
    } else {
      await this.upsertUser(tx, payload);
    }
    await this.recordEntityVersion(tx, {
      entityType: 'USER',
      entityId: payload.id,
      ...meta,
    });
  }

  private async upsertUser(
    tx: Prisma.TransactionClient,
    payload: UserSyncPayloadV1,
  ): Promise<void> {
    if (!payload.username) {
      throw new BadRequestException('User payload sin username');
    }
    const accessRole = payload.accessRoleCode
      ? await tx.accessRole.findUnique({
          where: { code: payload.accessRoleCode },
          select: { id: true },
        })
      : null;
    if (payload.accessRoleCode && !accessRole) {
      throw new BadRequestException(
        `El rol "${payload.accessRoleCode}" del usuario no existe en el destino.`,
      );
    }

    const existing = await tx.user.findUnique({ where: { id: payload.id } });
    const credentials = this.resolveReplicableCredentials(payload);
    const secondFactor = this.resolveSecondFactor(
      payload,
      existing?.secondFactorSecret ?? null,
    );
    await this.releaseUserUniqueValues(tx, payload, credentials.pinLookup);

    const common = {
      username: payload.username,
      email: payload.email,
      firstName: payload.firstName,
      lastName: payload.lastName,
      role: payload.role,
      accessRoleId: accessRole?.id ?? null,
      isActive: Boolean(payload.isActive),
      themePreference: payload.themePreference,
      workDays: payload.workDays ?? [],
      ...credentials,
      ...secondFactor,
    };
    const invalidatesSessions =
      existing !== null &&
      (existing.role !== common.role ||
        existing.accessRoleId !== common.accessRoleId ||
        existing.isActive !== common.isActive ||
        (credentials.passwordHash !== undefined &&
          credentials.passwordHash !== existing.passwordHash) ||
        (credentials.pinHash !== undefined &&
          credentials.pinHash !== existing.pinHash) ||
        // Las sesiones abiertas sin código dejan de servir al activarlo.
        Boolean(secondFactor.secondFactorSecret));

    await tx.user.upsert({
      where: { id: payload.id },
      create: {
        id: payload.id,
        createdAt: reqDate(payload.createdAt, 'user.createdAt'),
        ...common,
      },
      update: {
        ...common,
        ...(invalidatesSessions ? { tokenVersion: { increment: 1 } } : {}),
      },
    });

    const userId = payload.id;
    await tx.userExtraDay.deleteMany({ where: { userId } });
    if (payload.extraDays?.length) {
      await tx.userExtraDay.createMany({
        data: payload.extraDays.map((extra) => ({
          userId,
          date: reqDate(extra.date, 'user.extraDays.date'),
          notes: extra.notes,
        })),
      });
    }
    await tx.waiterZoneAssignment.deleteMany({ where: { userId } });
    if (payload.waiterZones?.length) {
      await tx.waiterZoneAssignment.createMany({
        data: payload.waiterZones.map((zone) => ({
          userId,
          day: zone.day,
          floor: zone.floor,
        })),
      });
    }
    await tx.cookKitchenAssignment.deleteMany({ where: { userId } });
    if (payload.kitchenAssignments?.length) {
      const kitchens = await tx.kitchen.findMany({
        where: {
          id: { in: payload.kitchenAssignments.map((item) => item.kitchenId) },
        },
        select: { id: true },
      });
      const known = new Set(kitchens.map((kitchen) => kitchen.id));
      await tx.cookKitchenAssignment.createMany({
        data: payload.kitchenAssignments
          .filter((item) => known.has(item.kitchenId))
          .map((item) => ({
            userId,
            kitchenId: item.kitchenId,
            dayOfWeek: item.dayOfWeek,
          })),
      });
    }
  }

  /**
   * Una credencial ausente en el origen no borra la del destino. El PIN sólo se replica
   * si ambos servidores comparten PIN_PEPPER: con otra clave nunca podría encontrarse.
   */
  private resolveReplicableCredentials(payload: UserSyncPayloadV1): {
    passwordHash?: string;
    pinHash?: string;
    pinLookup?: string;
  } {
    const incoming = payload.credentials;
    if (!incoming) return {};
    const hasPin = Boolean(incoming.pinHash && incoming.pinLookup);
    const samePepper =
      Boolean(incoming.pinPepperFingerprint) &&
      incoming.pinPepperFingerprint === this.pinHasher?.pepperFingerprint();
    if (hasPin && !samePepper) {
      this.logger.warn(
        `PIN del usuario ${payload.id} no replicado: PIN_PEPPER es distinto en cada servidor.`,
      );
    }
    return {
      ...(incoming.passwordHash ? { passwordHash: incoming.passwordHash } : {}),
      ...(hasPin && samePepper
        ? {
            pinHash: incoming.pinHash as string,
            pinLookup: incoming.pinLookup as string,
          }
        : {}),
    };
  }

  /**
   * A diferencia de las demás credenciales, desactivarlo en el origen también lo quita aquí:
   * es la forma de recuperar el acceso si se pierde el teléfono. Si no cambió, se conserva
   * lo que esta copia ya anotó como usado.
   */
  private resolveSecondFactor(
    payload: UserSyncPayloadV1,
    current: string | null,
  ): {
    secondFactorSecret?: string | null;
    secondFactorLastStep?: null;
    secondFactorRecovery?: string[];
  } {
    const incoming = payload.credentials?.secondFactor;
    if (!incoming || incoming.secret === current) return {};
    if (
      incoming.secret &&
      payload.credentials?.pinPepperFingerprint !==
        this.pinHasher?.pepperFingerprint()
    ) {
      this.logger.warn(
        `Segundo código del usuario ${payload.id} no replicado: PIN_PEPPER es distinto en cada servidor.`,
      );
      return {};
    }
    return {
      secondFactorSecret: incoming.secret,
      secondFactorLastStep: null,
      secondFactorRecovery: incoming.secret ? incoming.recovery : [],
    };
  }

  /** Libera usuario, correo o PIN ocupados por otra cuenta del destino; prevalece el origen. */
  private async releaseUserUniqueValues(
    tx: Prisma.TransactionClient,
    payload: UserSyncPayloadV1,
    pinLookup?: string,
  ): Promise<void> {
    const other = { not: payload.id };
    const sameUsername = await tx.user.findFirst({
      where: { username: payload.username, id: other },
      select: { id: true },
    });
    if (sameUsername) {
      await tx.user.update({
        where: { id: sameUsername.id },
        data: {
          username: `${payload.username}__old_${sameUsername.id.slice(0, 6)}`,
          isActive: false,
          tokenVersion: { increment: 1 },
        },
      });
    }
    if (payload.email) {
      await tx.user.updateMany({
        where: { email: payload.email, id: other },
        data: { email: null },
      });
    }
    if (pinLookup) {
      await tx.user.updateMany({
        where: { pinLookup, id: other },
        data: { pinHash: null, pinLookup: null },
      });
    }
  }
}
