import {
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  ParseIntPipe,
  Post,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { IsArray, IsOptional, IsString } from 'class-validator';
import {
  AllowInReadOnlyQueryMode,
  Permissions,
  Public,
  Roles,
  UserRoleDto,
} from '../../common';
import {
  ReceiveSyncBatchDto,
  ReceiveSyncBatchResponseDto,
} from '../dto/sync-batch.dto';
import type { SyncReceiverProfileDto } from '../dto/cloud-connection.dto';
import type {
  SyncPeerStatusDto,
  SyncRemoteCheckpointDto,
  SyncStatusResponseDto,
} from '../dto/sync-status.dto';
import { SyncAuthGuard } from '../guards/sync-auth.guard';
import { ContingencyRecoveryService } from '../services/contingency-recovery.service';
import { SyncReceiverService } from '../services/sync-receiver.service';
import { SyncSenderService } from '../services/sync-sender.service';
import { SyncStatusService } from '../services/sync-status.service';
import { WriteAuthorityService } from '../services/write-authority.service';

export class RetryFailedSyncEventsDto {
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  eventIds?: string[];
}

@ApiTags('sync')
@Controller('sync')
export class SyncController {
  constructor(
    private readonly receiver: SyncReceiverService,
    private readonly sender: SyncSenderService,
    private readonly status: SyncStatusService,
    @Optional() private readonly writeAuthority?: WriteAuthorityService,
    @Optional() private readonly recovery?: ContingencyRecoveryService,
  ) {}

  @Public()
  @AllowInReadOnlyQueryMode()
  @SkipThrottle()
  @UseGuards(SyncAuthGuard)
  @Post('batches')
  @HttpCode(HttpStatus.OK)
  receiveBatch(
    @Body() dto: ReceiveSyncBatchDto,
  ): Promise<ReceiveSyncBatchResponseDto> {
    // Un local que no se enteró del cambio no puede sobrescribir lo que vende la nube.
    if (this.writeAuthority?.isCloudPrimary?.()) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CLOUD_ONLY_ACTIVE',
        message: 'La nube está vendiendo y no recibe cambios de un local.',
      });
    }
    return this.receiver.receiveBatch(dto);
  }

  @Public()
  @SkipThrottle()
  @UseGuards(SyncAuthGuard)
  @Get('remote-checkpoint')
  getRemoteCheckpoints(): Promise<SyncRemoteCheckpointDto[]> {
    return this.status.getCheckpoints();
  }

  @Public()
  @SkipThrottle()
  @UseGuards(SyncAuthGuard)
  @Get('authority-probe')
  getAuthorityProbe() {
    const snap = this.writeAuthority?.getSnapshot();
    return {
      nodeOriginId: snap?.nodeOriginId ?? 'unknown',
      operationalMode: snap?.operationalMode ?? 'read_only_query',
      writeEnabled: snap?.writeEnabled ?? false,
      activeOriginId: snap?.activeOriginId ?? null,
      generation: snap?.generation ?? 1,
      credentialKeyFingerprint: this.status.getCredentialKeyFingerprint(),
      serverTimestamp: new Date().toISOString(),
    };
  }

  /** Permite a un servidor local comprobar esta nube antes de conectarse a ella. */
  @Public()
  @SkipThrottle()
  @UseGuards(SyncAuthGuard)
  @Get('receiver-profile')
  getReceiverProfile(
    @Query('originId') originId: string,
    @Query('generation', ParseIntPipe) generation: number,
  ): Promise<SyncReceiverProfileDto> {
    return this.status.getReceiverProfile(originId, generation);
  }

  @Public()
  @AllowInReadOnlyQueryMode()
  @SkipThrottle()
  @UseGuards(SyncAuthGuard)
  @Get('export-outbox')
  exportOutbox(
    @Query('originId') originId?: string,
    @Query('generation') generation?: string,
    @Query('afterSequence') afterSequence?: string,
    @Query('limit') limit?: string,
  ) {
    if (!this.recovery) {
      throw new ServiceUnavailableException(
        'Servicio de exportación de contingencia no disponible.',
      );
    }
    return this.recovery.exportOutboxSlice({
      originId,
      generation:
        generation !== undefined && generation !== ''
          ? Number(generation)
          : undefined,
      afterSequence:
        afterSequence !== undefined && afterSequence !== ''
          ? Number(afterSequence)
          : 0,
      limit: limit !== undefined && limit !== '' ? Number(limit) : 100,
    });
  }

  @Roles(UserRoleDto.admin)
  @Permissions('settings.read')
  @Get('status')
  getStatus(): Promise<SyncStatusResponseDto> {
    return this.status.getStatus();
  }

  @Roles(UserRoleDto.admin)
  @Permissions('settings.read')
  @Get('peer')
  getPeerStatus(): Promise<SyncPeerStatusDto> {
    return this.status.getPeerStatus();
  }

  @Roles(UserRoleDto.admin)
  @Permissions('settings.manage')
  @Post('flush')
  @HttpCode(HttpStatus.OK)
  flushPending() {
    return this.sender.flushPendingBatches();
  }

  @Roles(UserRoleDto.admin)
  @Permissions('settings.manage')
  @Post('retry-failed')
  @HttpCode(HttpStatus.OK)
  async retryFailed(@Body() dto: RetryFailedSyncEventsDto) {
    const requeued = await this.sender.retryFailedEvents(dto.eventIds);
    const flushResult = await this.sender.flushPendingBatches();
    return { requeued, ...flushResult };
  }
}
