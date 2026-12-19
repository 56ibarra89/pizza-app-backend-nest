import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  AllowInReadOnlyQueryMode,
  CurrentUser,
  Permissions,
  Roles,
  UserRoleDto,
} from '../../common';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface';
import { ContingencyReadinessService } from '../services/contingency-readiness.service';
import {
  ContingencyRecoveryService,
  type ReconciliationResolutionAction,
} from '../services/contingency-recovery.service';
import {
  WriteAuthorityService,
  type ContingencyAllowedOperations,
  type IsolationConfirmationMethod,
} from '../services/write-authority.service';

export class FenceLocalServerDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(400)
  reason!: string;
}

export class ConfirmLocalAuthorityDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(400)
  reason!: string;

  @IsBoolean()
  attestedHerokuNotInContingency!: boolean;
}

export class AllowedContingencyOperationsDto
  implements Partial<ContingencyAllowedOperations>
{
  @IsOptional()
  @IsBoolean()
  orders?: boolean;

  @IsOptional()
  @IsBoolean()
  kitchen?: boolean;

  @IsOptional()
  @IsBoolean()
  cash?: boolean;

  @IsOptional()
  @IsBoolean()
  payments?: boolean;

  @IsOptional()
  @IsBoolean()
  cancellations?: boolean;

  @IsOptional()
  @IsBoolean()
  invoicing?: boolean;
}

export class ActivateHerokuContingencyDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  incidentReason!: string;

  @IsIn(['API_FENCED_VERIFIED', 'PHYSICAL_POWER_OFF_ATTESTED'])
  isolationMethod!: IsolationConfirmationMethod;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  localFenceToken?: string;

  @IsOptional()
  @IsBoolean()
  attestedLocalPoweredOffOrServiceDisabled?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  localProbeUrl?: string;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => AllowedContingencyOperationsDto)
  allowedOperations?: AllowedContingencyOperationsDto;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  contingencyCorrelativoId?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  markTableIdsForReview?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  markShiftIdsForReview?: string[];
}

export class ClearUncertainEntityDto {
  @IsIn(['MESA', 'SHIFT'])
  entityType!: 'MESA' | 'SHIFT';

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  entityId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(400)
  reviewNotes!: string;
}

export class ReturnHerokuToQueryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(400)
  reason!: string;
}

export class PullFromHerokuDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  maxBatches?: number;
}

export class ResolveReconciliationItemDto {
  @IsIn(['KEEP_CLOUD', 'REQUEUE_LOCAL', 'MANUAL_ADJUSTMENT'])
  action!: ReconciliationResolutionAction;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  notes!: string;
}

export class ReopenLocalAfterCutoverDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(400)
  reason!: string;

  @IsOptional()
  @IsBoolean()
  skipRemoteProbe?: boolean;
}

@ApiTags('contingency')
@Controller('contingency')
@Roles(UserRoleDto.admin)
export class ContingencyController {
  constructor(
    private readonly writeAuthority: WriteAuthorityService,
    private readonly readiness: ContingencyReadinessService,
    @Optional() private readonly recovery?: ContingencyRecoveryService,
  ) {}

  private requireRecoveryService(): ContingencyRecoveryService {
    if (!this.recovery) {
      throw new ServiceUnavailableException(
        'El servicio de recuperación y conciliación no está disponible.',
      );
    }
    return this.recovery;
  }

  @Get('status')
  @Permissions('settings.read')
  getStatus() {
    return this.writeAuthority.getSnapshot();
  }

  @Get('readiness')
  @Permissions('settings.read')
  getReadiness() {
    return this.readiness.getReadinessReport();
  }

  @Post('fence-local')
  @AllowInReadOnlyQueryMode()
  @Permissions('settings.manage')
  @HttpCode(HttpStatus.OK)
  fenceLocal(
    @Body() dto: FenceLocalServerDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.writeAuthority.fenceLocalServer({
      actorUsername: user.username,
      reason: dto.reason,
    });
  }

  @Post('confirm-local-authority')
  @AllowInReadOnlyQueryMode()
  @Permissions('settings.manage')
  @HttpCode(HttpStatus.OK)
  confirmLocalAuthority(
    @Body() dto: ConfirmLocalAuthorityDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.writeAuthority.confirmLocalAuthorityAfterUncertainReboot({
      actorUsername: user.username,
      reason: dto.reason,
      attestedHerokuNotInContingency: dto.attestedHerokuNotInContingency,
    });
  }

  @Post('activate-heroku')
  @AllowInReadOnlyQueryMode()
  @Permissions('settings.manage')
  @HttpCode(HttpStatus.OK)
  activateHeroku(
    @Body() dto: ActivateHerokuContingencyDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.writeAuthority.activateHerokuContingency({
      actorUsername: user.username,
      incidentReason: dto.incidentReason,
      isolationMethod: dto.isolationMethod,
      localFenceToken: dto.localFenceToken,
      attestedLocalPoweredOffOrServiceDisabled:
        dto.attestedLocalPoweredOffOrServiceDisabled,
      localProbeUrl: dto.localProbeUrl,
      allowedOperations: dto.allowedOperations,
      contingencyCorrelativoId: dto.contingencyCorrelativoId,
      markTableIdsForReview: dto.markTableIdsForReview,
      markShiftIdsForReview: dto.markShiftIdsForReview,
    });
  }

  @Post('clear-uncertain-entity')
  @AllowInReadOnlyQueryMode()
  @Permissions('settings.manage')
  @HttpCode(HttpStatus.OK)
  clearUncertainEntity(
    @Body() dto: ClearUncertainEntityDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.writeAuthority.clearUncertainEntity({
      entityType: dto.entityType,
      entityId: dto.entityId,
      actorUsername: user.username,
      reviewNotes: dto.reviewNotes,
    });
  }

  @Post('return-heroku-to-query')
  @AllowInReadOnlyQueryMode()
  @Permissions('settings.manage')
  @HttpCode(HttpStatus.OK)
  returnHerokuToQuery(
    @Body() dto: ReturnHerokuToQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.writeAuthority.returnHerokuToReadOnlyQuery({
      actorUsername: user.username,
      reason: dto.reason,
    });
  }

  @Post('pull-from-heroku')
  @AllowInReadOnlyQueryMode()
  @Permissions('settings.manage')
  @HttpCode(HttpStatus.OK)
  pullFromHeroku(@Body() dto: PullFromHerokuDto) {
    return this.requireRecoveryService().pullContingencyFromHeroku({
      maxBatches: dto.maxBatches,
    });
  }

  @Get('reconciliation')
  @Permissions('settings.read')
  listReconciliation(@Query('status') status?: string) {
    return this.requireRecoveryService().listReconciliationItems(
      status?.trim() || undefined,
    );
  }

  @Post('reconciliation/:id/resolve')
  @AllowInReadOnlyQueryMode()
  @Permissions('settings.manage')
  @HttpCode(HttpStatus.OK)
  resolveReconciliation(
    @Param('id') id: string,
    @Body() dto: ResolveReconciliationItemDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.requireRecoveryService().resolveReconciliationItem({
      id,
      action: dto.action,
      notes: dto.notes,
      actorUsername: user.username,
    });
  }

  @Get('cutover-verification')
  @Permissions('settings.read')
  getCutoverVerification(@Query('skipRemoteProbe') skipRemoteProbe?: string) {
    return this.requireRecoveryService().getCutoverVerification({
      skipRemoteProbe: skipRemoteProbe === 'true',
    });
  }

  @Post('reopen-local')
  @AllowInReadOnlyQueryMode()
  @Permissions('settings.manage')
  @HttpCode(HttpStatus.OK)
  reopenLocal(
    @Body() dto: ReopenLocalAfterCutoverDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.requireRecoveryService().reopenLocalAfterCutover({
      actorUsername: user.username,
      reason: dto.reason,
      skipRemoteProbe: dto.skipRemoteProbe,
    });
  }
}
