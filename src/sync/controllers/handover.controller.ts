import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { AllowInReadOnlyQueryMode, Public } from '../../common';
import {
  AssumeCloudPrimaryDto,
  CloudCopyDto,
  ReleaseCloudPrimaryDto,
  type CloudCopyStatusDto,
  type CloudReleaseDto,
} from '../dto/cloud-connection.dto';
import { SyncAuthGuard } from '../guards/sync-auth.guard';
import { CloudPrimaryService } from '../services/cloud-primary.service';

/** Lo llama el servidor local con la clave de conexión para cambiar cuál de los dos vende. */
@ApiTags('sync')
@Controller('sync/handover')
@Public()
@AllowInReadOnlyQueryMode()
@SkipThrottle()
@UseGuards(SyncAuthGuard)
export class HandoverController {
  constructor(private readonly cloud: CloudPrimaryService) {}

  @Post('assume')
  @HttpCode(HttpStatus.NO_CONTENT)
  assume(@Body() dto: AssumeCloudPrimaryDto): Promise<void> {
    return this.cloud.assume(dto);
  }

  @Post('copy')
  @HttpCode(HttpStatus.OK)
  prepareCopy(@Body() dto: CloudCopyDto): Promise<CloudCopyStatusDto> {
    return this.cloud.prepareCopy(dto.copyId);
  }

  @Post('release')
  @HttpCode(HttpStatus.OK)
  release(
    @Body() dto: ReleaseCloudPrimaryDto,
  ): Promise<CloudReleaseDto | null> {
    return this.cloud.release(dto);
  }

  @Post('copy-complete')
  @HttpCode(HttpStatus.NO_CONTENT)
  completeCopy(@Body() dto: CloudCopyDto): Promise<void> {
    return this.cloud.completeCopy(dto.copyId);
  }
}
