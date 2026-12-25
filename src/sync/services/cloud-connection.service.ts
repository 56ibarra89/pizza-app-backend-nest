import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { Prisma, SyncOutboxStatus } from '@prisma/client';
import { PinHasherService } from '../../common/security/pin-hasher.service';
import { PrismaService } from '../../prisma/prisma.service';
import type {
  CloudAddressDto,
  CloudConnectionPlan,
  CloudConnectionStatusDto,
  CloudConnectionTestDto,
  CloudConnectionWarning,
  CloudTransferStatusDto,
  DisconnectCloudDto,
  SaveCloudConnectionDto,
  SyncReceiverProfileDto,
  TestCloudConnectionDto,
} from '../dto/cloud-connection.dto';
import { SYNC_ENTITY_TYPES } from '../entities/sync-payload.types';
import {
  CloudConnectionStore,
  type CloudTransfer,
} from './cloud-connection.store';
import { CloudFullSendService } from './cloud-full-send.service';
import { CloudPrimaryService } from './cloud-primary.service';
import { SyncConfigService } from './sync-config.service';
import { SyncSenderService } from './sync-sender.service';
import { WriteAuthorityService } from './write-authority.service';

/** Una nube suspendida por inactividad puede tardar en despertar. */
export const CLOUD_TIMEOUT_MS = 25_000;

export interface VerifiedCloud extends CloudConnectionTestDto {
  token: string;
  generation: number;
  supportsCloudOnly: boolean;
  contiguousSequence: number;
}

function describeTransfer(
  transfer: CloudTransfer | null,
): CloudTransferStatusDto | null {
  if (!transfer) return null;
  if (transfer.direction === 'TO_CLOUD') {
    return {
      direction: 'TO_CLOUD',
      phase: transfer.cancelled ? 'CANCELLING' : 'CONFIRMING',
      pendingCount: 0,
      rejectedCount: 0,
    };
  }
  const rejectedCount = transfer.completed?.rejectedCount ?? 0;
  return {
    direction: 'TO_LOCAL',
    phase: transfer.finishRequestedBy
      ? 'FINISHING'
      : !transfer.completed
        ? 'COPYING'
        : rejectedCount > 0
          ? 'NEEDS_ATTENTION'
          : 'READY',
    pendingCount: transfer.pendingCount,
    rejectedCount,
  };
}

/** Configura desde el programa con qué nube se sincroniza este servidor local. */
@Injectable()
export class CloudConnectionService {
  private isChanging = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: CloudConnectionStore,
    private readonly syncConfig: SyncConfigService,
    private readonly sender: SyncSenderService,
    private readonly fullSend: CloudFullSendService,
    private readonly writeAuthority: WriteAuthorityService,
    private readonly pinHasher: PinHasherService,
    private readonly cloudPrimary: CloudPrimaryService,
  ) {}

  async getStatus(): Promise<CloudConnectionStatusDto> {
    if (this.syncConfig.getRole() === 'receiver') return this.getCloudStatus();
    const editable = this.isLocalSender();
    const connection = editable ? this.store.get() : null;
    const url = editable
      ? (connection?.url ?? this.syncConfig.getRemoteBaseUrl())
      : null;
    return {
      mode:
        editable && this.store.isUnreadable()
          ? 'UNREADABLE'
          : (connection?.mode ?? (url ? 'LOCAL_AND_CLOUD' : 'NOT_CONFIGURED')),
      editable: editable && this.canSell(),
      url,
      keyConfigured: editable && Boolean(this.syncConfig.getSharedToken()),
      managedBy: connection ? 'PROGRAM' : url ? 'ENVIRONMENT' : null,
      updatedAt: connection?.updatedAt ?? null,
      updatedBy: connection?.updatedBy ?? null,
      fullSend: editable ? await this.fullSend.getStatus() : null,
      transfer: describeTransfer(connection?.transfer ?? null),
      canStartCloudOnly: false,
    };
  }

  private async getCloudStatus(): Promise<CloudConnectionStatusDto> {
    return {
      mode: this.writeAuthority.isCloudPrimary()
        ? 'CLOUD_ONLY'
        : 'NOT_CONFIGURED',
      editable: false,
      url: null,
      keyConfigured: false,
      managedBy: null,
      updatedAt: null,
      updatedBy: null,
      fullSend: null,
      transfer: null,
      canStartCloudOnly: await this.cloudPrimary.canStartStandalone(),
    };
  }

  /** Lo consulta cada computadora para recordar el enlace de la nube; nunca incluye la clave. */
  getAddress(): CloudAddressDto {
    if (!this.isLocalSender() || this.store.isUnreadable()) {
      return { mode: null, url: null };
    }
    if (this.syncConfig.isLocalOnly()) return { mode: 'LOCAL_ONLY', url: null };
    const url = this.syncConfig.getRemoteBaseUrl();
    if (this.syncConfig.isCloudOnly()) return { mode: 'CLOUD_ONLY', url };
    return { mode: url ? 'LOCAL_AND_CLOUD' : null, url };
  }

  async test(dto: TestCloudConnectionDto): Promise<CloudConnectionTestDto> {
    this.assertLocalSender();
    const { url, plan, warnings } = await this.verify(dto);
    if (plan !== 'BRING_FROM_CLOUD') this.assertCanChange();
    return { url, plan, warnings };
  }

  async save(
    dto: SaveCloudConnectionDto,
    actorUsername: string,
  ): Promise<CloudConnectionStatusDto> {
    return this.change(async () => {
      const cloud = await this.verify(dto);
      if (cloud.plan === 'BRING_FROM_CLOUD') throw this.unavailableCloud();
      if (cloud.url !== this.syncConfig.getRemoteBaseUrl()) {
        await this.assertPreviousCloudIdle(dto.confirmPreviousCloudIdle);
      }

      await this.sender.runWithSendingPaused(async () => {
        const now = new Date().toISOString();
        const previous = this.store.get();
        const base = {
          mode: 'LOCAL_AND_CLOUD' as const,
          url: cloud.url,
          token: cloud.token,
          updatedAt: now,
          updatedBy: actorUsername,
        };
        // El plan se decide con el envío detenido: un lote en curso pudo avanzar la cola.
        const plan = await this.resolvePlan(cloud.contiguousSequence);
        if (plan === 'CONTINUE') {
          this.store.save({
            ...base,
            afterSequence: previous?.afterSequence ?? 0,
            baseSequence: previous?.baseSequence ?? 0,
            fullSend: previous?.fullSend ?? null,
          });
          return;
        }

        const lastSequence = await this.fullSend.getLastSequence();
        const deletions = cloud.contiguousSequence
          ? await this.prisma.syncOutboxEvent.findMany({
              where: {
                operation: 'DELETE',
                sequenceNumber: { gt: BigInt(cloud.contiguousSequence) },
              },
              orderBy: { sequenceNumber: 'asc' },
            })
          : [];
        this.store.save({
          ...base,
          afterSequence: lastSequence,
          baseSequence: cloud.contiguousSequence,
          fullSend: {
            startedAt: now,
            queuedAt: null,
            fromSequence: lastSequence,
            throughSequence: null,
          },
        });
        await this.replaceQueueForNewCloud(lastSequence, deletions);
      });

      void this.fullSend.prepareIfNeeded();
      return this.getStatus();
    });
  }

  /** Deja al servidor local trabajando solo. No borra nada en la nube. */
  async disconnect(
    dto: DisconnectCloudDto,
    actorUsername: string,
  ): Promise<CloudConnectionStatusDto> {
    return this.change(async () => {
      if (this.syncConfig.isLocalOnly()) return this.getStatus();
      const url = this.syncConfig.getRemoteBaseUrl();
      if (url || this.store.isUnreadable()) {
        await this.assertPreviousCloudIdle(dto.confirmPreviousCloudIdle);
      }
      if (url && !dto.acceptUnsentChanges) {
        await this.sender.flushPendingBatches();
      }

      await this.sender.runWithSendingPaused(async () => {
        const previous = this.store.get();
        const unsent = url
          ? await this.prisma.syncOutboxEvent.count({
              where: { status: { not: SyncOutboxStatus.CONFIRMED } },
            })
          : 0;
        const isPreparing = Boolean(
          previous?.fullSend && !previous.fullSend.queuedAt,
        );
        if ((unsent > 0 || isPreparing) && !dto.acceptUnsentChanges) {
          throw new ConflictException({
            statusCode: 409,
            code: 'CLOUD_HAS_UNSENT_CHANGES',
            message:
              'La nube todavía no tiene todos los datos. Espera a que termine el envío o confirma que quieres quitarla así.',
          });
        }
        this.store.save({
          mode: 'LOCAL_ONLY',
          url,
          token: this.syncConfig.getSharedToken(),
          updatedAt: new Date().toISOString(),
          updatedBy: actorUsername,
          afterSequence: previous?.afterSequence ?? 0,
          baseSequence: previous?.baseSequence ?? 0,
          fullSend: null,
        });
        // Sin destino, sólo hacen falta las eliminaciones: el resto se envía completo al reconectar.
        await this.prisma.syncOutboxEvent.deleteMany({
          where: {
            status: { not: SyncOutboxStatus.CONFIRMED },
            operation: { not: 'DELETE' },
          },
        });
      });
      return this.getStatus();
    });
  }

  async restartFullSend(
    actorUsername: string,
  ): Promise<CloudConnectionStatusDto> {
    return this.change(async () => {
      await this.fullSend.restart(actorUsername);
      return this.getStatus();
    });
  }

  async change<T>(action: () => Promise<T>): Promise<T> {
    this.assertCanChange();
    return this.runExclusive(action);
  }

  isBusy(): boolean {
    return this.isChanging;
  }

  async runExclusive<T>(action: () => Promise<T>): Promise<T> {
    if (this.isChanging) {
      throw new ConflictException(
        'Ya se está cambiando la conexión con la nube.',
      );
    }
    this.isChanging = true;
    try {
      return await action();
    } finally {
      this.isChanging = false;
    }
  }

  private isLocalSender(): boolean {
    return (
      this.syncConfig.getRole() === 'sender' && !this.syncConfig.isCatalogOnly()
    );
  }

  private canSell(): boolean {
    const authority = this.writeAuthority.getSnapshot();
    return authority.operationalMode === 'local' && authority.writeEnabled;
  }

  private assertLocalSender(): void {
    if (!this.isLocalSender()) {
      throw new ConflictException({
        statusCode: 409,
        code: 'NOT_LOCAL_SERVER',
        message: 'La nube se configura desde el servidor local.',
      });
    }
  }

  private assertCanChange(): void {
    this.assertLocalSender();
    if (!this.canSell()) {
      throw new ConflictException({
        statusCode: 409,
        code: 'LOCAL_WITHOUT_AUTHORITY',
        message:
          'El servidor local no está vendiendo en este momento. Resuelve primero su estado antes de cambiar la nube.',
      });
    }
  }

  async verify(dto: TestCloudConnectionDto): Promise<VerifiedCloud> {
    const url = this.parseUrl(dto.url);
    const token = dto.token?.trim() || this.resolveSavedToken(url);
    if (!token || token.length < 24) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'CLOUD_KEY_REQUIRED',
        message: 'Escribe la clave de conexión de esa nube.',
      });
    }

    const profile = await this.fetchProfile(url, token);
    const originId = this.syncConfig.getOriginId();
    if (
      profile.operationalMode === 'cloud_primary' &&
      profile.nodeOriginId !== originId
    ) {
      return this.verifySellingCloud(url, token, profile);
    }
    if (
      profile.nodeOriginId === originId ||
      profile.operationalMode !== 'read_only_query' ||
      profile.writeEnabled ||
      (profile.activeOriginId !== null &&
        profile.activeOriginId !== originId) ||
      profile.generation > this.writeAuthority.getEffectiveGeneration()
    ) {
      throw this.unavailableCloud();
    }
    this.assertSameEntities(profile);

    const contiguousSequence = profile.checkpoint?.contiguousSequence ?? 0;
    const highestSequence = profile.checkpoint?.highestSequenceSeen ?? 0;
    if (
      (!profile.checkpoint && profile.hasOrders) ||
      highestSequence > (await this.getAssignedSequence())
    ) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CLOUD_BELONGS_TO_OTHER_DATA',
        message:
          'Esa nube tiene ventas que no salieron de este servidor. Usa una nube vacía para no mezclarlas.',
      });
    }

    const plan = await this.resolvePlan(contiguousSequence);
    const warnings: CloudConnectionWarning[] = [];
    if (profile.pinPepperFingerprint !== this.pinHasher.pepperFingerprint()) {
      warnings.push('PIN_NOT_SHARED');
    }
    if (plan === 'FULL_SEND' && contiguousSequence > 0) {
      warnings.push('CLOUD_HAS_PREVIOUS_DATA');
    }
    return {
      url,
      token,
      plan,
      warnings,
      contiguousSequence,
      generation: profile.generation,
      supportsCloudOnly: profile.supportsCloudOnly === true,
    };
  }

  /** La nube vende: sus datos sólo pueden venir a un local vacío o al mismo que se la entregó. */
  private async verifySellingCloud(
    url: string,
    token: string,
    profile: SyncReceiverProfileDto,
  ): Promise<VerifiedCloud> {
    this.assertSameEntities(profile);
    const [orders, shifts, photos] = await Promise.all([
      this.prisma.order.count(),
      this.prisma.shift.count(),
      this.prisma.productPhoto.count(),
    ]);
    const authority = this.writeAuthority.getSnapshot();
    const handedOver =
      ['fenced_isolated', 'recovery'].includes(authority.operationalMode) &&
      profile.priorOriginId === this.syncConfig.getOriginId();
    if (orders + shifts > 0 && !handedOver) {
      throw new ConflictException({
        statusCode: 409,
        code: 'LOCAL_HAS_OTHER_DATA',
        message:
          'Este servidor ya tiene ventas que no son de esa nube. Usa un servidor local nuevo para no mezclarlas.',
      });
    }
    const warnings: CloudConnectionWarning[] = [];
    if (profile.pinPepperFingerprint !== this.pinHasher.pepperFingerprint()) {
      warnings.push('PIN_NOT_SHARED');
    }
    if (photos === 0) warnings.push('PHOTOS_NOT_INCLUDED');
    return {
      url,
      token,
      plan: 'BRING_FROM_CLOUD',
      warnings,
      contiguousSequence: 0,
      generation: profile.generation,
      supportsCloudOnly: true,
    };
  }

  private assertSameEntities(profile: SyncReceiverProfileDto): void {
    const isMissing = SYNC_ENTITY_TYPES.some(
      (type) => !profile.supportedEntityTypes.includes(type),
    );
    if (isMissing) throw this.outdatedCloud();
  }

  private unavailableCloud(): ConflictException {
    return new ConflictException({
      statusCode: 409,
      code: 'CLOUD_NOT_AVAILABLE_AS_COPY',
      message:
        'Esa nube está vendiendo o pertenece a otro servidor. Para usarla como copia debe estar en modo consulta.',
    });
  }

  private parseUrl(raw: string): string {
    const address = raw.trim();
    try {
      const parsed = new URL(
        address.includes('://') ? address : `https://${address}`,
      );
      if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error('partes no permitidas');
      }
      const url = this.syncConfig.validateRemoteUrl(parsed.href);
      if (url) return url;
    } catch {
      // Se informa con el mismo mensaje: el enlace no sirve como dirección de la nube.
    }
    throw new BadRequestException({
      statusCode: 400,
      code: 'CLOUD_URL_INVALID',
      message:
        'El enlace de la nube no es válido. Debe empezar con https:// y no llevar usuario ni parámetros.',
    });
  }

  /** La clave guardada sólo se reutiliza con su mismo servidor: nunca se envía a otro enlace. */
  private resolveSavedToken(url: string): string | null {
    const savedUrl =
      this.store.get()?.url ?? this.syncConfig.getRemoteBaseUrl();
    return savedUrl && new URL(savedUrl).origin === new URL(url).origin
      ? this.syncConfig.getSharedToken()
      : null;
  }

  private async fetchProfile(
    url: string,
    token: string,
  ): Promise<SyncReceiverProfileDto> {
    const query = new URLSearchParams({
      originId: this.syncConfig.getOriginId(),
      generation: String(this.writeAuthority.getEffectiveGeneration()),
    });
    let response: Response;
    try {
      response = await fetch(`${url}/sync/receiver-profile?${query}`, {
        redirect: 'error',
        signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
    } catch {
      throw new BadGatewayException({
        statusCode: 502,
        code: 'CLOUD_UNREACHABLE',
        message:
          'No se pudo conectar con esa nube. Revisa el enlace y el internet.',
      });
    }
    if (response.status === 401) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'CLOUD_KEY_REJECTED',
        message: 'La nube respondió, pero no aceptó la clave de conexión.',
      });
    }
    if (response.status === 403 || response.status === 503) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CLOUD_NOT_PREPARED',
        message:
          'Esa nube no está preparada para recibir la copia. Falta configurarla como receptora en su servidor.',
      });
    }
    if (response.status === 404) throw this.outdatedCloud();
    const profile = (await response
      .json()
      .catch(() => null)) as SyncReceiverProfileDto | null;
    if (!response.ok || !Array.isArray(profile?.supportedEntityTypes)) {
      throw new BadGatewayException({
        statusCode: 502,
        code: 'CLOUD_UNEXPECTED_RESPONSE',
        message: 'Ese enlace no respondió como una nube de Pizza To Go.',
      });
    }
    return profile;
  }

  outdatedCloud(): ConflictException {
    return new ConflictException({
      statusCode: 409,
      code: 'CLOUD_OUTDATED',
      message:
        'Ese enlace no es una nube de Pizza To Go o tiene una versión anterior. Actualízala primero.',
    });
  }

  /**
   * La nube continúa sólo si ya tiene todo lo confirmado. Tras trabajar en «solo local» siempre
   * se envía todo, porque esos cambios no quedaron en la cola.
   */
  private async resolvePlan(
    contiguousSequence: number,
  ): Promise<CloudConnectionPlan> {
    if (contiguousSequence === 0 || this.syncConfig.isLocalOnly()) {
      return 'FULL_SEND';
    }
    const lastConfirmed = await this.prisma.syncOutboxEvent.findFirst({
      where: { status: SyncOutboxStatus.CONFIRMED },
      orderBy: { sequenceNumber: 'desc' },
      select: { sequenceNumber: true },
    });
    return lastConfirmed &&
      contiguousSequence >= Number(lastConfirmed.sequenceNumber)
      ? 'CONTINUE'
      : 'FULL_SEND';
  }

  private async getAssignedSequence(): Promise<number> {
    const [row] = await this.prisma.$queryRaw<Array<{ value: bigint }>>`
      SELECT last_value AS value FROM "SyncOutboxEvent_sequenceNumber_seq"
    `;
    return Number(row?.value ?? 0);
  }

  private async assertPreviousCloudIdle(confirmed?: boolean): Promise<void> {
    if (!this.syncConfig.getRemoteBaseUrl() && !this.store.isUnreadable()) {
      return;
    }
    const remote = await this.writeAuthority
      .probeRemoteAuthority(CLOUD_TIMEOUT_MS)
      .catch(() => null);
    if (remote) {
      if (remote.operationalMode !== 'read_only_query' || remote.writeEnabled) {
        throw new ConflictException({
          statusCode: 409,
          code: 'PREVIOUS_CLOUD_ACTIVE',
          message:
            'La nube actual está vendiendo. Termina primero la emergencia antes de cambiarla.',
        });
      }
      return;
    }
    if (!confirmed) {
      throw new ConflictException({
        statusCode: 409,
        code: 'PREVIOUS_CLOUD_UNREACHABLE',
        message:
          'No se pudo consultar la nube actual. Confirma que nadie está vendiendo en ella para continuar.',
      });
    }
  }

  /** Lo pendiente era para la nube anterior: el envío completo lo reemplaza con el estado actual. */
  private async replaceQueueForNewCloud(
    lastSequence: number,
    deletions: Prisma.SyncOutboxEventGetPayload<object>[],
  ): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.syncOutboxEvent.deleteMany({
        where: {
          sequenceNumber: { lte: BigInt(lastSequence) },
          status: { not: SyncOutboxStatus.CONFIRMED },
        },
      }),
      ...deletions.map((event) =>
        this.prisma.syncOutboxEvent.create({
          data: {
            originId: event.originId,
            generation: event.generation,
            schemaVersion: event.schemaVersion,
            entityType: event.entityType,
            entityId: event.entityId,
            operation: event.operation,
            entityVersionAt: event.entityVersionAt,
            businessDate: event.businessDate,
            payload: event.payload as Prisma.InputJsonValue,
          },
        }),
      ),
    ]);
  }
}
