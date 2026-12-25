import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Put,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  AllowInReadOnlyQueryMode,
  CurrentUser,
  Permissions,
  Roles,
  UserRoleDto,
} from '../../common';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface';
import {
  CancelCloudOnlyDto,
  DisconnectCloudDto,
  SaveCloudConnectionDto,
  TestCloudConnectionDto,
  type CloudAddressDto,
  type CloudConnectionStatusDto,
  type CloudConnectionTestDto,
} from '../dto/cloud-connection.dto';
import { CloudConnectionService } from '../services/cloud-connection.service';
import { CloudPrimaryService } from '../services/cloud-primary.service';
import { CloudTransferService } from '../services/cloud-transfer.service';
import { SyncConfigService } from '../services/sync-config.service';

@ApiTags('sync')
@Controller('sync/cloud')
export class CloudConnectionController {
  constructor(
    private readonly cloud: CloudConnectionService,
    private readonly transfer: CloudTransferService,
    private readonly cloudPrimary: CloudPrimaryService,
    private readonly syncConfig: SyncConfigService,
  ) {}

  @Roles(UserRoleDto.admin)
  @Permissions('settings.read')
  @Get()
  getStatus(): Promise<CloudConnectionStatusDto> {
    return this.cloud.getStatus();
  }

  /** Cualquier sesión puede consultarlo: cada computadora recuerda el enlace, sin la clave. */
  @Get('address')
  getAddress(): CloudAddressDto {
    return this.cloud.getAddress();
  }

  @Roles(UserRoleDto.admin)
  @Permissions('settings.manage')
  @AllowInReadOnlyQueryMode()
  @Post('test')
  @HttpCode(HttpStatus.OK)
  test(@Body() dto: TestCloudConnectionDto): Promise<CloudConnectionTestDto> {
    return this.cloud.test(dto);
  }

  @Roles(UserRoleDto.admin)
  @Permissions('settings.manage')
  @Put()
  save(
    @Body() dto: SaveCloudConnectionDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CloudConnectionStatusDto> {
    return this.cloud.save(dto, user.username);
  }

  @Roles(UserRoleDto.admin)
  @Permissions('settings.manage')
  @Post('disconnect')
  @HttpCode(HttpStatus.OK)
  disconnect(
    @Body() dto: DisconnectCloudDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CloudConnectionStatusDto> {
    return this.cloud.disconnect(dto, user.username);
  }

  /** «Solo nube»: desde el local entrega la venta; en una nube sin local, empieza a vender. */
  @Roles(UserRoleDto.admin)
  @Permissions('settings.manage')
  @AllowInReadOnlyQueryMode()
  @Post('cloud-only')
  @HttpCode(HttpStatus.OK)
  async useCloudOnly(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CloudConnectionStatusDto> {
    if (this.syncConfig.getRole() !== 'receiver') {
      return this.transfer.handOverToCloud(user.username);
    }
    await this.cloudPrimary.startStandalone(user.username);
    return this.cloud.getStatus();
  }

  @Roles(UserRoleDto.admin)
  @Permissions('settings.manage')
  @AllowInReadOnlyQueryMode()
  @Post('cloud-only/cancel')
  @HttpCode(HttpStatus.OK)
  cancelCloudOnly(
    @Body() dto: CancelCloudOnlyDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CloudConnectionStatusDto> {
    return this.transfer.cancelHandover(dto, user.username);
  }

  @Roles(UserRoleDto.admin)
  @Permissions('settings.manage')
  @AllowInReadOnlyQueryMode()
  @Post('return-to-local')
  @HttpCode(HttpStatus.OK)
  bringFromCloud(
    @Body() dto: TestCloudConnectionDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CloudConnectionStatusDto> {
    return this.transfer.bringFromCloud(dto, user.username);
  }

  @Roles(UserRoleDto.admin)
  @Permissions('settings.manage')
  @AllowInReadOnlyQueryMode()
  @Post('return-to-local/finish')
  @HttpCode(HttpStatus.OK)
  finishReturn(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CloudConnectionStatusDto> {
    return this.transfer.finishReturn(user.username);
  }

  @Roles(UserRoleDto.admin)
  @Permissions('settings.manage')
  @Post('full-send')
  @HttpCode(HttpStatus.OK)
  restartFullSend(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CloudConnectionStatusDto> {
    return this.cloud.restartFullSend(user.username);
  }
}
