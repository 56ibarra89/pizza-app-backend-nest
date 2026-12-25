import {
  BadGatewayException,
  ConflictException,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { SyncOutboxStatus } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import type {
  CancelCloudOnlyDto,
  CloudConnectionStatusDto,
  CloudCopyStatusDto,
  CloudReleaseDto,
  TestCloudConnectionDto,
} from '../dto/cloud-connection.dto';
import {
  assertNoOpenWork,
  countEssentialData,
  findMissingData,
} from '../validators/server-handover.validator';
import {
  CLOUD_TIMEOUT_MS,
  CloudConnectionService,
} from './cloud-connection.service';
import {
  CloudConnectionStore,
  type CloudTransfer,
  type ToCloudTransfer,
  type ToLocalTransfer,
} from './cloud-connection.store';
import { CloudFullSendService } from './cloud-full-send.service';
import type { SyncOutboxExportResponseDto } from './contingency-recovery.service';
import { SyncConfigService } from './sync-config.service';
import { SyncReceiverService } from './sync-receiver.service';
import { SyncSenderService } from './sync-sender.service';
import { WriteAuthorityService } from './write-authority.service';

const COUNT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const PAGE_SIZE = 100;
/** Lo que el local no aceptó se vuelve a intentar completo, sin saturar a la nube. */
const RETRY_ROUND_MS = 60_000;

/** La nube entendió la solicitud y la rechazó: no hay duda de su respuesta. */
class CloudRejection extends ConflictException {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super({ statusCode: 409, code, message });
  }
}

/**
 * Corre en el servidor local: entrega la venta a la nube («Solo nube») y la trae de vuelta con
 * todos sus datos. El avance se guarda en disco y cada paso puede repetirse, y el local sólo
 * reabre cuando la nube confirmó que ya no vende.
 */
@Injectable()
export class CloudTransferService implements OnApplicationBootstrap {
  private readonly logger = new Logger(CloudTransferService.name);
  private work: Promise<void> | null = null;
  private nextRoundAt = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: CloudConnectionStore,
    private readonly syncConfig: SyncConfigService,
    private readonly connection: CloudConnectionService,
    private readonly fullSend: CloudFullSendService,
    private readonly sender: SyncSenderService,
    private readonly receiver: SyncReceiverService,
    private readonly writeAuthority: WriteAuthorityService,
  ) {}

  onApplicationBootstrap(): void {
    this.settleInterruptedChange();
  }

  /** Entrega la venta a la nube cuando se comprobó que ya tiene todo. */
  async handOverToCloud(
    actorUsername: string,
  ): Promise<CloudConnectionStatusDto> {
    return this.connection.change(async () => {
      const fullSend = await this.fullSend.getStatus();
      if (fullSend && fullSend.phase !== 'DONE') throw this.incompleteCopy();
      const url = this.syncConfig.getRemoteBaseUrl();
      if (!url) {
        throw new ConflictException({
          statusCode: 409,
          code: 'CLOUD_NOT_CONFIGURED',
          message:
            'Agrega primero la nube y espera a que reciba todos los datos.',
        });
      }
      const cloud = await this.connection.verify({ url });
      if (!cloud.supportsCloudOnly) throw this.connection.outdatedCloud();
      await assertNoOpenWork(this.prisma, 'en el local');
      // Lo pendiente se adelanta con la caja todavía abierta, para que el cierre sea breve.
      await this.sendEverything();

      await this.writeAuthority.runWithWritesClosed(async () => {
        await assertNoOpenWork(this.prisma, 'en el local');
        await this.sendEverything();
        const originId = this.syncConfig.getOriginId();
        const originGeneration = this.writeAuthority.getEffectiveGeneration();
        const since = new Date(Date.now() - COUNT_WINDOW_MS);
        const [last, counts] = await Promise.all([
          this.prisma.syncOutboxEvent.findFirst({
            where: { originId, generation: originGeneration },
            orderBy: { sequenceNumber: 'desc' },
            select: { sequenceNumber: true },
          }),
          countEssentialData(this.prisma, since),
        ]);
        this.saveTransfer(
          {
            direction: 'TO_CLOUD',
            cancelled: false,
            request: {
              originId,
              originGeneration,
              finalSequence: Number(last?.sequenceNumber ?? 0),
              generation: Math.max(originGeneration, cloud.generation) + 1,
              countedSince: since.toISOString(),
              counts,
              requestedBy: actorUsername,
            },
          },
          actorUsername,
        );
        await this.writeAuthority.fenceLocalServer({
          actorUsername,
          reason: 'El negocio pasa a trabajar solo con la nube.',
        });
      });

      await this.confirmHandover();
      return this.connection.getStatus();
    });
  }

  /** La nube no llegó a confirmar: el local vuelve a vender. */
  async cancelHandover(
    dto: CancelCloudOnlyDto,
    actorUsername: string,
  ): Promise<CloudConnectionStatusDto> {
    await this.work;
    return this.connection.runExclusive(async () => {
      const transfer = this.getTransfer();
      if (transfer?.direction !== 'TO_CLOUD' || transfer.cancelled) {
        throw new ConflictException({
          statusCode: 409,
          code: 'NOTHING_TO_CANCEL',
          message: 'No hay un cambio a «Solo nube» pendiente de confirmar.',
        });
      }
      try {
        await this.undoHandover(transfer, actorUsername);
      } catch (err) {
        if (err instanceof CloudRejection) throw err;
        if (!dto.confirmPreviousCloudIdle) {
          throw new ConflictException({
            statusCode: 409,
            code: 'PREVIOUS_CLOUD_UNREACHABLE',
            message:
              'No se pudo consultar la nube. Confirma que nadie está vendiendo en ella para continuar.',
          });
        }
        await this.reopenLocal(transfer.request.generation, actorUsername);
        this.saveTransfer(
          { ...transfer, cancelled: true },
          actorUsername,
          'LOCAL_AND_CLOUD',
        );
      }
      return this.connection.getStatus();
    });
  }

  /** Empieza a traer todo desde la nube, que sigue vendiendo mientras tanto. */
  async bringFromCloud(
    dto: TestCloudConnectionDto,
    actorUsername: string,
  ): Promise<CloudConnectionStatusDto> {
    await this.work;
    return this.connection.runExclusive(async () => {
      const cloud = await this.connection.verify(dto);
      const current = this.getTransfer();
      if (
        cloud.plan !== 'BRING_FROM_CLOUD' ||
        current?.direction === 'TO_CLOUD' ||
        (current?.direction === 'TO_LOCAL' && current.finishRequestedBy)
      ) {
        throw new ConflictException({
          statusCode: 409,
          code: 'CLOUD_NOT_SELLING',
          message: 'Esa nube no está vendiendo: no hay datos que traer.',
        });
      }
      this.store.save({
        mode: 'CLOUD_ONLY',
        url: cloud.url,
        token: cloud.token,
        updatedAt: new Date().toISOString(),
        updatedBy: actorUsername,
        afterSequence: this.store.get()?.afterSequence ?? 0,
        baseSequence: this.store.get()?.baseSequence ?? 0,
        fullSend: null,
        transfer: {
          direction: 'TO_LOCAL',
          copyId: randomUUID(),
          cursor: 0,
          pendingCount: 0,
          rejectedCount: 0,
          completed: null,
          finishRequestedBy: null,
          released: null,
        },
      });
      if (!this.isLocalBlocked()) {
        await this.writeAuthority.fenceLocalServer({
          actorUsername,
          reason: 'Este servidor recibe los datos de la nube antes de vender.',
        });
      }
      this.nextRoundAt = 0;
      setImmediate(() => void this.advance());
      return this.connection.getStatus();
    });
  }

  /** La nube deja de vender, se trae lo último y el local toma la venta. */
  async finishReturn(actorUsername: string): Promise<CloudConnectionStatusDto> {
    await this.work;
    return this.connection.runExclusive(async () => {
      const transfer = this.getTransfer();
      if (
        transfer?.direction !== 'TO_LOCAL' ||
        transfer.completed?.rejectedCount !== 0
      ) {
        throw new ConflictException({
          statusCode: 409,
          code: 'COPY_NOT_READY',
          message: 'Todavía faltan datos por traer desde la nube.',
        });
      }
      // Desde aquí la nube puede haber cerrado aunque no llegue su respuesta.
      this.saveTransfer({ ...transfer, finishRequestedBy: actorUsername });
      await this.tryCompleteReturn();
      return this.connection.getStatus();
    });
  }

  /** Avanza la copia y termina lo que haya quedado a medias por un corte o un reinicio. */
  @Cron(CronExpression.EVERY_10_SECONDS)
  async advance(): Promise<void> {
    if (this.work || this.connection.isBusy()) return;
    this.settleInterruptedChange();
    const transfer = this.getTransfer();
    if (!transfer) return;
    this.work = this.advanceTransfer(transfer)
      .catch((err: unknown) => {
        this.logger.warn(
          `El cambio de servidor sigue pendiente (${err instanceof ConflictException || err instanceof BadGatewayException ? err.message : 'error interno'}).`,
        );
      })
      .finally(() => {
        this.work = null;
      });
    await this.work;
  }

  private async advanceTransfer(transfer: CloudTransfer): Promise<void> {
    if (transfer.direction === 'TO_LOCAL') {
      if (Date.now() < this.nextRoundAt) return;
      if (transfer.finishRequestedBy) return this.tryCompleteReturn();
      return this.pullCopy();
    }
    if (!transfer.cancelled) return this.confirmHandover();
    await this.releaseUnusedCloud(transfer);
    this.saveTransfer(null, undefined, 'LOCAL_AND_CLOUD');
  }

  /**
   * Un apagado justo entre guardar el modo y cambiar la autoridad deja ambos distintos. Quien
   * decide es la autoridad: si este servidor vende, no está en «Solo nube».
   */
  private settleInterruptedChange(): void {
    if (this.connection.isBusy() || !this.syncConfig.isCloudOnly()) return;
    const authority = this.writeAuthority.getSnapshot();
    if (authority.operationalMode === 'local' && authority.writeEnabled) {
      this.saveTransfer(null, undefined, 'LOCAL_AND_CLOUD');
    }
  }

  private async sendEverything(): Promise<void> {
    // El envío deja asentar los cambios recién guardados y puede coincidir con el programado.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      while ((await this.sender.flushPendingBatches()).batchesSent > 0);
      const unsent = await this.sender.runWithSendingPaused(() =>
        this.prisma.syncOutboxEvent.count({
          where: { status: { not: SyncOutboxStatus.CONFIRMED } },
        }),
      );
      if (unsent === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw this.incompleteCopy();
  }

  private async confirmHandover(): Promise<void> {
    const transfer = this.getTransfer();
    if (transfer?.direction !== 'TO_CLOUD') return;
    // Nunca se pide a la nube que venda con este servidor abierto.
    if (!this.isLocalBlocked()) return;
    try {
      await this.callCloud('/sync/handover/assume', transfer.request);
    } catch (err) {
      if (!(err instanceof CloudRejection)) return;
      await this.undoHandover(transfer, transfer.request.requestedBy);
      throw err;
    }
    this.saveTransfer(null);
  }

  private async undoHandover(
    transfer: ToCloudTransfer,
    actorUsername: string,
  ): Promise<void> {
    try {
      await this.releaseUnusedCloud(transfer);
    } catch (err) {
      if (
        err instanceof CloudRejection &&
        err.code === 'CLOUD_ALREADY_SELLING'
      ) {
        // La respuesta se perdió, pero la nube sí tomó la venta.
        this.saveTransfer(null);
      }
      throw err;
    }
    const { generation } = transfer.request;
    await this.sender.announceGeneration(generation + 1);
    await this.reopenLocal(generation, actorUsername);
    this.saveTransfer(null, actorUsername, 'LOCAL_AND_CLOUD');
  }

  private releaseUnusedCloud(transfer: ToCloudTransfer): Promise<unknown> {
    return this.callCloud('/sync/handover/release', {
      generation: transfer.request.generation,
      requestedBy: transfer.request.requestedBy,
    });
  }

  private async pullCopy(): Promise<void> {
    const transfer = this.requireReturn();
    const { originId, generation, prepared } =
      await this.callCloud<CloudCopyStatusDto>('/sync/handover/copy', {
        copyId: transfer.copyId,
      });
    await this.pullEvents(originId, generation);
    if (!prepared) return;

    const { rejectedCount } = this.requireReturn();
    if (rejectedCount === 0) {
      this.saveTransfer({
        ...this.requireReturn(),
        completed: { rejectedCount: 0 },
      });
      return;
    }
    // Un dato puede depender de otro que viene después: la siguiente vuelta lo resuelve.
    this.saveTransfer({
      ...this.requireReturn(),
      cursor: 0,
      rejectedCount: 0,
      completed: { rejectedCount },
    });
    this.nextRoundAt = transfer.completed ? Date.now() + RETRY_ROUND_MS : 0;
  }

  private async pullEvents(
    originId: string,
    generation: number,
  ): Promise<void> {
    for (;;) {
      const transfer = this.requireReturn();
      const query = new URLSearchParams({
        originId,
        generation: String(generation),
        afterSequence: String(transfer.cursor),
        limit: String(PAGE_SIZE),
      });
      const page = await this.callCloud<SyncOutboxExportResponseDto>(
        `/sync/export-outbox?${query}`,
      );
      const events = page.batch?.events ?? [];
      if (!page.batch || events.length === 0) {
        this.saveTransfer({ ...transfer, pendingCount: 0 });
        return;
      }
      const result = await this.receiver.receiveBatch(page.batch);
      const cursor = events[events.length - 1].sequenceNumber;
      this.saveTransfer({
        ...transfer,
        cursor,
        pendingCount: Math.max(0, page.highestSequenceInStore - cursor),
        rejectedCount: transfer.rejectedCount + result.rejectedEvents.length,
      });
    }
  }

  private async tryCompleteReturn(): Promise<void> {
    try {
      await this.completeReturn();
    } catch (err) {
      if (err instanceof CloudRejection) {
        if (err.code === 'COPY_INCOMPLETE') {
          this.nextRoundAt = Date.now() + RETRY_ROUND_MS;
        } else {
          // La nube sigue vendiendo, por ejemplo con la caja abierta: hay que volver a pedirlo.
          this.saveTransfer({
            ...this.requireReturn(),
            finishRequestedBy: null,
          });
        }
      }
      throw err;
    }
  }

  private async completeReturn(): Promise<void> {
    let transfer = this.requireReturn();
    const requestedBy = transfer.finishRequestedBy ?? 'system';
    if (!transfer.released) {
      const status = await this.callCloud<CloudCopyStatusDto>(
        '/sync/handover/copy',
        { copyId: transfer.copyId },
      );
      const released = await this.callCloud<CloudReleaseDto>(
        '/sync/handover/release',
        {
          copyId: transfer.copyId,
          requestedBy,
          generation: Math.max(
            status.generation,
            this.writeAuthority.getEffectiveGeneration(),
          ),
        },
      );
      transfer = { ...this.requireReturn(), released };
      this.saveTransfer(transfer);
    }
    const released = transfer.released!;

    await this.pullEvents(released.originId, released.generation);
    if (!(await this.hasEverything(released))) {
      // Con la nube cerrada, una vuelta completa recoge lo que se hubiera saltado.
      this.saveTransfer({
        ...this.requireReturn(),
        cursor: 0,
        rejectedCount: 0,
      });
      await this.pullEvents(released.originId, released.generation);
      if (!(await this.hasEverything(released))) {
        throw new CloudRejection(
          'COPY_INCOMPLETE',
          'La nube ya no vende, pero falta comprobar algunos datos en este servidor. Se seguirá intentando.',
        );
      }
    }

    const generation = Math.max(
      released.generation,
      this.writeAuthority.getEffectiveGeneration(),
    );
    // Lo que este servidor tuviera por enviar es anterior a lo que acaba de recibir.
    await this.prisma.syncOutboxEvent.deleteMany({
      where: { status: { not: SyncOutboxStatus.CONFIRMED } },
    });
    await this.sender.announceGeneration(generation + 1);
    await this.reopenLocal(generation, requestedBy, released);
    const { copyId } = transfer;
    this.saveTransfer(null, requestedBy, 'LOCAL_AND_CLOUD');
    await this.callCloud('/sync/handover/copy-complete', { copyId }).catch(
      () => undefined,
    );
  }

  private async hasEverything(released: CloudReleaseDto): Promise<boolean> {
    const [received, counts] = await Promise.all([
      this.prisma.syncReceipt.count({
        where: {
          originId: released.originId,
          generation: released.generation,
          sequenceNumber: {
            gt: BigInt(released.fromSequence),
            lte: BigInt(released.finalSequence),
          },
        },
      }),
      countEssentialData(this.prisma, new Date(released.countedSince)),
    ]);
    return (
      received === released.eventCount &&
      findMissingData(released.counts, counts).length === 0
    );
  }

  private async reopenLocal(
    generation: number,
    actorUsername: string,
    released?: CloudReleaseDto,
  ): Promise<void> {
    await this.writeAuthority.reopenLocalWriteAuthority({
      actorUsername,
      reason: 'El servidor local vuelve a vender.',
      nextGeneration: generation + 1,
      priorOriginId: released?.originId,
      priorGeneration: released?.generation,
      priorContiguousSequence: released?.finalSequence,
    });
  }

  private isLocalBlocked(): boolean {
    const mode = this.writeAuthority.getOperationalMode();
    return mode === 'fenced_isolated' || mode === 'recovery';
  }

  private getTransfer(): CloudTransfer | null {
    return this.syncConfig.getRole() === 'sender'
      ? (this.store.get()?.transfer ?? null)
      : null;
  }

  private requireReturn(): ToLocalTransfer {
    const transfer = this.getTransfer();
    if (transfer?.direction !== 'TO_LOCAL') {
      throw new ConflictException('No hay datos en camino desde la nube.');
    }
    return transfer;
  }

  private saveTransfer(
    transfer: CloudTransfer | null,
    updatedBy?: string,
    mode: 'CLOUD_ONLY' | 'LOCAL_AND_CLOUD' = 'CLOUD_ONLY',
  ): void {
    const current = this.store.get();
    this.store.save({
      url: current?.url ?? this.syncConfig.getRemoteBaseUrl(),
      token: current?.token ?? this.syncConfig.getSharedToken(),
      afterSequence: current?.afterSequence ?? 0,
      baseSequence: current?.baseSequence ?? 0,
      updatedAt: updatedBy
        ? new Date().toISOString()
        : (current?.updatedAt ?? new Date().toISOString()),
      updatedBy: updatedBy ?? current?.updatedBy ?? 'system',
      fullSend: null,
      mode,
      transfer,
    });
  }

  private incompleteCopy(): ConflictException {
    return new ConflictException({
      statusCode: 409,
      code: 'CLOUD_COPY_INCOMPLETE',
      message:
        'La nube todavía no tiene todos los datos. Espera a que termine el envío e intenta de nuevo.',
    });
  }

  private async callCloud<T = unknown>(
    path: string,
    body?: unknown,
  ): Promise<T> {
    const url = this.syncConfig.getRemoteBaseUrl();
    const token = this.syncConfig.getSharedToken();
    let response: Response;
    try {
      response = await fetch(`${url}${path}`, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS + 10_000),
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw this.unreachable();
    }
    const text = await response.text().catch(() => '');
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // Una página de error de la plataforma no es una respuesta de la nube.
    }
    if (response.ok) return data as T;
    const error = data as { code?: unknown; message?: unknown } | null;
    if (
      response.status === 409 &&
      typeof error?.code === 'string' &&
      typeof error.message === 'string'
    ) {
      throw new CloudRejection(error.code, error.message);
    }
    throw this.unreachable();
  }

  private unreachable(): BadGatewayException {
    return new BadGatewayException({
      statusCode: 502,
      code: 'CLOUD_UNREACHABLE',
      message:
        'No se pudo confirmar con la nube. Revisa el internet; el cambio se retoma solo.',
    });
  }
}
