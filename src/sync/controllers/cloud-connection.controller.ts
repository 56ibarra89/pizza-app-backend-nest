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
import { CurrentUser, Permissions, Roles, UserRoleDto } from '../../common';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface';
import {
  DisconnectCloudDto,
  SaveCloudConnectionDto,
  TestCloudConnectionDto,
  type CloudAddressDto,
  type CloudConnectionStatusDto,
  type CloudConnectionTestDto,
} from '../dto/cloud-connection.dto';
import { CloudConnectionService } from '../services/cloud-connection.service';

@ApiTags('sync')
@Controller('sync/cloud')
export class CloudConnectionController {
  constructor(private readonly cloud: CloudConnectionService) {}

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
