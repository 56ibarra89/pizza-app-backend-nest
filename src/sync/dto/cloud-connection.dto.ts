import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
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
}

/** `CONTINUE`: es la nube que ya tiene la copia. `FULL_SEND`: hay que enviarle todos los datos. */
export type CloudConnectionPlan = 'CONTINUE' | 'FULL_SEND';

export type CloudConnectionWarning =
  | 'PIN_NOT_SHARED'
  | 'CLOUD_HAS_PREVIOUS_DATA';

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

export interface CloudConnectionStatusDto {
  mode: 'LOCAL_AND_CLOUD' | 'LOCAL_ONLY' | 'NOT_CONFIGURED' | 'UNREADABLE';
  /** Sólo el servidor local que vende puede cambiar la conexión. */
  editable: boolean;
  url: string | null;
  keyConfigured: boolean;
  managedBy: 'PROGRAM' | 'ENVIRONMENT' | null;
  updatedAt: string | null;
  updatedBy: string | null;
  fullSend: CloudFullSendStatusDto | null;
}

export interface CloudAddressDto {
  mode: 'LOCAL_AND_CLOUD' | 'LOCAL_ONLY' | null;
  url: string | null;
}
