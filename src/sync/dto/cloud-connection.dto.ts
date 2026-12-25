import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import type { SyncEntityType } from '../entities/sync-payload.types';

export class TestCloudConnectionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  url!: string;

  /** Si falta, se usa la clave ya guardada. La auditoría oculta este campo por su nombre. */
  @IsOptional()
  @IsString()
  @MinLength(24, {
    message: 'La clave de conexión debe tener al menos 24 caracteres.',
  })
  @MaxLength(512)
  token?: string;
}

export class SaveCloudConnectionDto extends TestCloudConnectionDto {
  /** El responsable confirma que la nube anterior no está vendiendo cuando no se puede consultar. */
  @IsOptional()
  @IsBoolean()
  confirmPreviousCloudIdle?: boolean;
}

export class DisconnectCloudDto {
  @IsOptional()
  @IsBoolean()
  confirmPreviousCloudIdle?: boolean;

  /** Acepta que la nube se quede sin los cambios que aún no se enviaron. */
  @IsOptional()
  @IsBoolean()
  acceptUnsentChanges?: boolean;
}

export class CancelCloudOnlyDto {
  /** El responsable confirma que nadie vende en la nube cuando no se puede consultar. */
  @IsOptional()
  @IsBoolean()
  confirmPreviousCloudIdle?: boolean;
}

export class EssentialCountsDto {
  @IsInt() @Min(0) products!: number;
  @IsInt() @Min(0) users!: number;
  @IsInt() @Min(0) customers!: number;
  @IsInt() @Min(0) tables!: number;
  @IsInt() @Min(0) invoiceRanges!: number;
  @IsInt() @Min(0) recentOrders!: number;
  @IsInt() @Min(0) recentShifts!: number;
}

/** El servidor local, ya bloqueado, pide a la nube que venda. */
export class AssumeCloudPrimaryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  originId!: string;

  @IsInt()
  @Min(1)
  originGeneration!: number;

  @IsInt()
  @Min(0)
  finalSequence!: number;

  @IsInt()
  @Min(2)
  generation!: number;

  @IsDateString()
  countedSince!: string;

  @ValidateNested()
  @Type(() => EssentialCountsDto)
  counts!: EssentialCountsDto;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  requestedBy!: string;
}

export class CloudCopyDto {
  @IsUUID()
  copyId!: string;
}

export class ReleaseCloudPrimaryDto {
  @IsInt()
  @Min(1)
  generation!: number;

  /** Sin copia, la nube sólo se retira si no registró nada desde que tomó la venta. */
  @IsOptional()
  @IsUUID()
  copyId?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  requestedBy!: string;
}

export interface CloudCopyStatusDto {
  originId: string;
  generation: number;
  /** Todo lo que había en la nube ya está en la cola. */
  prepared: boolean;
}

export interface CloudReleaseDto {
  originId: string;
  generation: number;
  finalSequence: number;
  /** La copia empieza después de esta secuencia. */
  fromSequence: number;
  eventCount: number;
  countedSince: string;
  counts: EssentialCountsDto;
}

/** Respuesta de la nube a un servidor local que quiere conectarse. */
export interface SyncReceiverProfileDto {
  nodeOriginId: string;
  operationalMode: string;
  writeEnabled: boolean;
  activeOriginId: string | null;
  generation: number;
  supportedEntityTypes: SyncEntityType[];
  pinPepperFingerprint: string | null;
  checkpoint: {
    contiguousSequence: number;
    highestSequenceSeen: number;
  } | null;
  hasOrders: boolean;
  /** Ausentes en una nube anterior a «Solo nube». */
  supportsCloudOnly?: boolean;
  priorOriginId?: string | null;
}

/**
 * `CONTINUE`: es la nube que ya tiene la copia. `FULL_SEND`: hay que enviarle todos los datos.
 * `BRING_FROM_CLOUD`: la nube es la que vende y sus datos se traen a este servidor.
 */
export type CloudConnectionPlan = 'CONTINUE' | 'FULL_SEND' | 'BRING_FROM_CLOUD';

export type CloudConnectionWarning =
  | 'PIN_NOT_SHARED'
  | 'CLOUD_HAS_PREVIOUS_DATA'
  | 'PHOTOS_NOT_INCLUDED';

export interface CloudConnectionTestDto {
  url: string;
  plan: CloudConnectionPlan;
  warnings: CloudConnectionWarning[];
}

export interface CloudFullSendStatusDto {
  phase: 'PREPARING' | 'SENDING' | 'NEEDS_ATTENTION' | 'DONE';
  startedAt: string;
  pendingCount: number;
  failedCount: number;
}

export interface CloudTransferStatusDto {
  direction: 'TO_CLOUD' | 'TO_LOCAL';
  /**
   * `CONFIRMING`: la nube aún no confirma que tomó la venta. `CANCELLING`: el local ya vende y
   * falta avisar a la nube. `READY`: el local ya tiene todo y puede volver a vender.
   */
  phase:
    | 'CONFIRMING'
    | 'CANCELLING'
    | 'COPYING'
    | 'NEEDS_ATTENTION'
    | 'READY'
    | 'FINISHING';
  pendingCount: number;
  rejectedCount: number;
}

export interface CloudConnectionStatusDto {
  mode:
    | 'LOCAL_AND_CLOUD'
    | 'LOCAL_ONLY'
    | 'CLOUD_ONLY'
    | 'NOT_CONFIGURED'
    | 'UNREADABLE';
  /** Sólo el servidor local que vende puede cambiar la conexión. */
  editable: boolean;
  url: string | null;
  keyConfigured: boolean;
  managedBy: 'PROGRAM' | 'ENVIRONMENT' | null;
  updatedAt: string | null;
  updatedBy: string | null;
  fullSend: CloudFullSendStatusDto | null;
  transfer: CloudTransferStatusDto | null;
  /** Esta nube nunca tuvo un servidor local y puede empezar a vender sola. */
  canStartCloudOnly: boolean;
}

export interface CloudAddressDto {
  mode: 'LOCAL_AND_CLOUD' | 'LOCAL_ONLY' | 'CLOUD_ONLY' | null;
  url: string | null;
}
