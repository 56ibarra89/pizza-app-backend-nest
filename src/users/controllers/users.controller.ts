import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Request,
  ForbiddenException,
  Query,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { UsersService } from '../services/users.service';
import { CreateUserDto } from '../dto/create-user.dto';
import { UpdateUserDto } from '../dto/update-user.dto';
import {
  DisableSecondFactorDto,
  EnableSecondFactorDto,
  SecondFactorPasswordDto,
} from '../dto/second-factor.dto';
import { SecondFactorService } from '../services/second-factor.service';
import { UpdateOwnProfileDto } from '../dto/update-own-profile.dto';
import { toUserResponseDto } from '../mappers/users.mapper';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserRoleDto } from '../dto/user-role.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface';
import { Permissions } from '../../common';
import { AvailableDriversQueryDto } from '../dto/available-drivers-query.dto';
import { CreateUserExtraDayDto } from '../dto/create-user-extra-day.dto';
import { UpdateWaiterZonesDto } from '../dto/update-waiter-zones.dto';
import { getBusinessDateParts } from '../../common/time/business-time.util';

const AUTHENTICATED_ROLES = [
  UserRoleDto.admin,
  UserRoleDto.cajero,
  UserRoleDto.cajero_principal,
  UserRoleDto.mesero,
  UserRoleDto.cocinero,
  UserRoleDto.despachador,
  UserRoleDto.motorizado,
];

@ApiTags('users')
@Roles(UserRoleDto.admin)
@Controller('users')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly secondFactor: SecondFactorService,
  ) {}

  @Get('drivers')
  @Permissions('users.directory')
  @Roles(...AUTHENTICATED_ROLES)
  getAvailableDrivers(@Query() query: AvailableDriversQueryDto) {
    return this.users.getAvailableDrivers(query.date);
  }

  @Get('waiters')
  @Permissions('tables.operate')
  @Roles(
    UserRoleDto.admin,
    UserRoleDto.cajero,
    UserRoleDto.cajero_principal,
    UserRoleDto.despachador,
  )
  getActiveWaiters() {
    return this.users.getActiveWaiters();
  }

  @Get('directory')
  @Permissions('users.directory')
  @Roles(...AUTHENTICATED_ROLES)
  async getDirectory() {
    const list = await this.users.getAll();
    return list.map((user) => ({
      id: user.id,
      username: user.username,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role,
      accessRoleId: user.accessRoleId,
      accessRoleName: user.accessRoleName,
      isActive: user.isActive,
      workDays: user.workDays,
      extraDays: user.extraDays?.map((day) => ({
        date: day.date.toISOString(),
        notes: day.notes,
      })),
    }));
  }

  @Get()
  @Permissions('users.read')
  @Roles(
    UserRoleDto.admin,
    UserRoleDto.cajero,
    UserRoleDto.cajero_principal,
    UserRoleDto.mesero,
    UserRoleDto.cocinero,
    UserRoleDto.despachador,
    UserRoleDto.motorizado,
  )
  async getAll() {
    const list = await this.users.getAll();
    return list.map(toUserResponseDto);
  }

  @Get('motorizados/delivery-stats')
  @Permissions('delivery.read')
  @Roles(
    UserRoleDto.admin,
    UserRoleDto.cajero,
    UserRoleDto.cajero_principal,
    UserRoleDto.despachador,
    UserRoleDto.motorizado,
  )
  async getDeliveryStats(@Query('date') date: string) {
    if (!date) {
      date = getBusinessDateParts(new Date()).ymd;
    }
    return this.users.getDeliveryStats(date);
  }

  @Get('security-review')
  @Permissions('users.manage')
  getSecurityReview() {
    return this.users.getSecurityReview();
  }

  @Get(':id')
  @Permissions('users.read')
  @Roles(...AUTHENTICATED_ROLES)
  async getById(@Param('id', new ParseUUIDPipe()) id: string) {
    const user = await this.users.getById(id);
    return toUserResponseDto(user);
  }

  @Get('username/:username')
  @Roles(
    UserRoleDto.admin,
    UserRoleDto.cajero,
    UserRoleDto.cajero_principal,
    UserRoleDto.mesero,
    UserRoleDto.cocinero,
    UserRoleDto.despachador,
    UserRoleDto.motorizado,
  )
  async getByUsername(
    @Param('username') username: string,
    @Request()
    req: { user: { role: UserRoleDto; username: string; id: string } },
  ) {
    if (req.user.role !== UserRoleDto.admin && req.user.username !== username) {
      throw new ForbiddenException('No tienes permiso para ver este perfil.');
    }
    const user = await this.users.getByUsername(username);
    return toUserResponseDto(user);
  }

  @Post()
  @Permissions('users.manage')
  async create(
    @Body() dto: CreateUserDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    const created = await this.users.create(dto, actor);
    return toUserResponseDto(created);
  }

  @Patch('me')
  @Roles(...AUTHENTICATED_ROLES)
  async updateOwnProfile(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateOwnProfileDto,
  ) {
    const updated = await this.users.updateOwnProfile(user.id, dto);
    return toUserResponseDto(updated);
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('me/second-factor/prepare')
  prepareSecondFactor(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SecondFactorPasswordDto,
  ) {
    return this.secondFactor.prepare(user.id, dto.currentPassword);
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('me/second-factor/enable')
  enableSecondFactor(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: EnableSecondFactorDto,
  ) {
    return this.secondFactor.enable(user.id, dto);
  }

  /** Para cualquier rol: quien deja de ser administrador puede quitarlo. */
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('me/second-factor/disable')
  @Roles(...AUTHENTICATED_ROLES)
  disableSecondFactor(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: DisableSecondFactorDto,
  ) {
    return this.secondFactor.disable(user.id, dto);
  }

  @Patch(':id')
  @Permissions('users.manage')
  async update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateUserDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    const updated = await this.users.update(id, dto, actor);
    return toUserResponseDto(updated);
  }

  @Delete(':id')
  @Permissions('users.manage')
  delete(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.users.delete(id, actor);
  }

  @Post(':id/unlock')
  @Permissions('users.manage')
  async unlock(@Param('id', new ParseUUIDPipe()) id: string) {
    const updated = await this.users.unlockUser(id);
    return toUserResponseDto(updated);
  }

  @Roles(UserRoleDto.admin)
  @Post(':id/extra-days')
  @Permissions('users.manage')
  async addExtraDay(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: CreateUserExtraDayDto,
  ) {
    return this.users.addExtraDay(id, body.date, body.notes);
  }

  @Roles(UserRoleDto.admin)
  @Delete(':id/extra-days/:date')
  @Permissions('users.manage')
  async removeExtraDay(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('date') date: string,
  ) {
    return this.users.removeExtraDay(id, date);
  }

  @Get(':id/zones')
  @Permissions('tables.read')
  @Roles(
    UserRoleDto.admin,
    UserRoleDto.cajero,
    UserRoleDto.cajero_principal,
    UserRoleDto.mesero,
    UserRoleDto.despachador,
  )
  async getWaiterZones(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.users.getWaiterZones(id);
  }

  @Put(':id/zones')
  @Permissions('tables.assign_zones')
  @Roles(UserRoleDto.admin)
  async updateWaiterZones(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpdateWaiterZonesDto,
  ) {
    return this.users.updateWaiterZones(id, body.zones);
  }
}
