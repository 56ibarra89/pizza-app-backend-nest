import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import type { IUsersRepository } from '../interfaces/users.repository';
import type { UserEntity } from '../entities/user.entity';
import type { UserRoleDto } from '../dto/user-role.dto';
import { fromDbRole, toDbRole } from '../mappers/user-role.mapper';
import { DEFAULT_ROLE_PERMISSIONS } from '../../access-control/permission-catalog';
import { PinHasherService } from '../../common/security/pin-hasher.service';
import { PinAttemptService } from '../../common/security/pin-attempt.service';
import type { WeekDay } from '@prisma/client';
import { SyncOutboxWriterService } from '../../sync/services/sync-outbox-writer.service';

@Injectable()
export class PrismaUsersRepository implements IUsersRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pinHasher: PinHasherService,
    private readonly pinAttempts: PinAttemptService,
    @Optional() private readonly syncOutbox?: SyncOutboxWriterService,
  ) {}

  async getAll(): Promise<UserEntity[]> {
    const users = await this.prisma.user.findMany({
      orderBy: { username: 'asc' },
      include: { extraDays: true, accessRole: true },
    });
    return users.map((u) => this.mapUser(u));
  }

  async getAvailableDrivers(date: string) {
    const day = new Date(`${date}T00:00:00Z`);
    const weekday = [
      'SUNDAY',
      'MONDAY',
      'TUESDAY',
      'WEDNESDAY',
      'THURSDAY',
      'FRIDAY',
      'SATURDAY',
    ][day.getUTCDay()] as WeekDay;
    const users = await this.prisma.user.findMany({
      where: {
        isActive: true,
        role: 'MOTORIZADO',
        OR: [
          { workDays: { has: weekday } },
          { extraDays: { some: { date: day } } },
        ],
      },
      select: {
        id: true,
        username: true,
        firstName: true,
        lastName: true,
        role: true,
        isActive: true,
      },
      orderBy: { username: 'asc' },
    });
    return users.map((user) => ({ ...user, role: fromDbRole(user.role) }));
  }

  async findById(id: string): Promise<UserEntity | null> {
    const found = await this.prisma.user.findUnique({
      where: { id },
      include: { extraDays: true, accessRole: true },
    });
    return found ? this.mapUser(found) : null;
  }

  async findByUsername(username: string): Promise<UserEntity | null> {
    const found = await this.prisma.user.findUnique({
      where: { username },
      include: { extraDays: true, accessRole: true },
    });
    return found ? this.mapUser(found) : null;
  }

  async findByEmail(email: string): Promise<UserEntity | null> {
    const found = await this.prisma.user.findUnique({
      where: { email },
      include: { extraDays: true, accessRole: true },
    });
    return found ? this.mapUser(found) : null;
  }

  async findByIdentifier(identifier: string): Promise<UserEntity | null> {
    const found = await this.prisma.user.findFirst({
      where: {
        OR: [{ username: identifier }, { email: identifier }],
      },
      include: { extraDays: true, accessRole: true },
    });
    return found ? this.mapUser(found) : null;
  }

  async findByPin(
    pin: string,
    options: {
      allowedRoles?: UserRoleDto[];
      requiredPermissions?: string[];
      attemptScope?: string;
      attemptScopes?: string[];
      exposeLockout?: boolean;
    } = {},
  ): Promise<UserEntity | null> {
    const scopes = options.attemptScopes?.length
      ? options.attemptScopes
      : [options.attemptScope || 'pin-login'];
    await this.pinAttempts.assertAllowed(scopes);

    const found = await this.prisma.user.findUnique({
      where: { pinLookup: this.pinHasher.lookup(pin) },
      include: {
        extraDays: true,
        accessRole: {
          include: { permissions: { include: { permission: true } } },
        },
      },
    });
    const hashMatches = found?.pinHash
      ? await this.pinHasher.verify(pin, found.pinHash)
      : false;
    if (!found?.pinHash) {
      await this.pinHasher.consumeVerificationTime(pin);
    }

    const mapped = found && hashMatches ? this.mapUser(found) : null;
    const isLockedOut = Boolean(
      mapped?.lockedUntil && mapped.lockedUntil.getTime() > Date.now(),
    );
    const accessRoleActive = found?.accessRole
      ? found.accessRole.isActive !== false
      : true;
    const roleAllowed =
      !options.allowedRoles?.length ||
      (mapped ? options.allowedRoles.includes(mapped.role) : false);
    const permissionCodes = new Set(
      found?.accessRole
        ? accessRoleActive
          ? (found.accessRole.permissions?.map(
              (entry) => entry.permission.code,
            ) ?? [])
          : []
        : mapped
          ? (DEFAULT_ROLE_PERMISSIONS[mapped.role] ?? [])
          : [],
    );
    const permissionsAllowed =
      !options.requiredPermissions?.length ||
      options.requiredPermissions.every((code) => permissionCodes.has(code));
    if (
      !mapped ||
      !mapped.isActive ||
      isLockedOut ||
      !accessRoleActive ||
      !roleAllowed ||
      !permissionsAllowed
    ) {
      const lockout = await this.pinAttempts.registerPinFailure(scopes);
      if (options.exposeLockout) {
        throw new HttpException(
          {
            statusCode: HttpStatus.UNAUTHORIZED,
            message: 'PIN incorrecto.',
            retryAfterSeconds: lockout.retryAfterSeconds,
          },
          HttpStatus.UNAUTHORIZED,
        );
      }
      return null;
    }

    await this.pinAttempts.registerSuccess(scopes);
    return mapped;
  }

  async registerFailedLoginAttempt(id: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "User"
      SET
        "failedLoginAttempts" = CASE
          WHEN "failedLoginAttempts" + 1 >= 5 THEN 0
          ELSE "failedLoginAttempts" + 1
        END,
        "lockoutLevel" = CASE
          WHEN "failedLoginAttempts" + 1 >= 5 THEN LEAST("lockoutLevel" + 1, 3)
          ELSE "lockoutLevel"
        END,
        "lockedUntil" = CASE
          WHEN "failedLoginAttempts" + 1 >= 5 THEN
            (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + (
              CASE LEAST("lockoutLevel", 3)
                WHEN 0 THEN INTERVAL '30 seconds'
                WHEN 1 THEN INTERVAL '60 seconds'
                WHEN 2 THEN INTERVAL '120 seconds'
                ELSE INTERVAL '300 seconds'
              END
            )
          ELSE "lockedUntil"
        END,
        "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      WHERE "id" = ${id}
    `;
  }

  async registerSuccessfulLogin(id: string): Promise<void> {
    await this.prisma.user.update({
      where: { id },
      data: {
        lastVisit: new Date(),
        failedLoginAttempts: 0,
        lockoutLevel: 0,
        lockedUntil: null,
      },
    });
  }

  async incrementTokenVersion(id: string): Promise<UserEntity> {
    const updated = await this.prisma.user.update({
      where: { id },
      data: { tokenVersion: { increment: 1 } },
      include: { extraDays: true, accessRole: true },
    });
    return this.mapUser(updated);
  }

  async create(data: {
    username: string;
    email?: string;
    firstName: string;
    lastName: string;
    pinHash: string;
    pinLookup: string;
    passwordHash?: string;
    role: UserRoleDto;
    accessRoleId?: string;
    isActive: boolean;
    workDays?: string[];
  }): Promise<UserEntity> {
    const created = await this.prisma.$transaction(async (tx) => {
      if (data.accessRoleId) {
        const roles = await tx.$queryRaw<
          Array<{ isActive: boolean }>
        >`SELECT "isActive" FROM "AccessRole" WHERE id = ${data.accessRoleId} FOR UPDATE`;
        if (!roles[0]?.isActive)
          throw new ConflictException(
            'El rol seleccionado está inactivo o no existe',
          );
      }
      const user = await tx.user.create({
        data: {
          username: data.username,
          email: data.email,
          firstName: data.firstName,
          lastName: data.lastName,
          pinHash: data.pinHash,
          pinLookup: data.pinLookup,
          passwordHash: data.passwordHash,
          role: toDbRole(data.role),
          accessRoleId: data.accessRoleId,
          isActive: data.isActive,
          workDays: data.workDays as any,
        },
        include: { extraDays: true, accessRole: true },
      });
      await this.syncOutbox?.recordUserById(tx, user.id);
      return user;
    });
    return this.mapUser(created);
  }

  async update(
    id: string,
    data: {
      username?: string;
      email?: string | null;
      firstName?: string;
      lastName?: string;
      pinHash?: string;
      pinLookup?: string;
      passwordHash?: string | null;
      role?: UserRoleDto;
      accessRoleId?: string;
      isActive?: boolean;
      failedLoginAttempts?: number;
      lockoutLevel?: number;
      lockedUntil?: Date | null;
      lastVisit?: Date | null;
      themePreference?: string;
      tokenVersion?: number;
      workDays?: string[];
      secondFactorSecret?: string | null;
      secondFactorLastStep?: number | null;
      secondFactorRecovery?: string[];
    },
  ): Promise<UserEntity> {
    const updated = await this.prisma.$transaction(async (tx) => {
      if (
        data.role !== undefined ||
        data.accessRoleId !== undefined ||
        data.isActive !== undefined
      ) {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(19731021)::text`;
        if (data.accessRoleId) {
          const roles = await tx.$queryRaw<
            Array<{ isActive: boolean }>
          >`SELECT "isActive" FROM "AccessRole" WHERE id = ${data.accessRoleId} FOR UPDATE`;
          if (!roles[0]?.isActive)
            throw new ConflictException(
              'El rol seleccionado está inactivo o no existe',
            );
        }
        const current = await tx.user.findUnique({
          where: { id },
          include: { accessRole: true },
        });
        const nextAccessRole = data.accessRoleId
          ? await tx.accessRole.findUnique({ where: { id: data.accessRoleId } })
          : current?.accessRole;
        const wasAdmin =
          current?.isActive &&
          (current.accessRole?.code === 'admin' ||
            (!current.accessRoleId && current.role === 'ADMIN'));
        const remainsAdmin =
          data.isActive !== false &&
          (data.role
            ? toDbRole(data.role) === 'ADMIN'
            : current?.role === 'ADMIN') &&
          (!nextAccessRole ||
            (nextAccessRole.code === 'admin' &&
              nextAccessRole.isActive !== false));
        if (wasAdmin && !remainsAdmin) {
          const count = await tx.user.count({
            where: {
              isActive: true,
              role: 'ADMIN',
              OR: [
                { accessRoleId: null },
                { accessRole: { code: 'admin', isActive: true } },
              ],
            },
          });
          if (count <= 1)
            throw new ConflictException(
              'No se puede desactivar o cambiar el rol del último administrador activo.',
            );
        }
      }
      const user = await tx.user.update({
        where: { id },
        data: {
          username: data.username,
          email: data.email,
          firstName: data.firstName,
          lastName: data.lastName,
          pinHash: data.pinHash,
          pinLookup: data.pinLookup,
          passwordHash: data.passwordHash,
          role: data.role ? toDbRole(data.role) : undefined,
          accessRoleId: data.accessRoleId,
          isActive: data.isActive,
          failedLoginAttempts: data.failedLoginAttempts,
          lockoutLevel: data.lockoutLevel,
          lockedUntil: data.lockedUntil,
          lastVisit: data.lastVisit,
          themePreference: data.themePreference,
          tokenVersion:
            data.tokenVersion === undefined ? undefined : { increment: 1 },
          secondFactorSecret: data.secondFactorSecret,
          secondFactorLastStep: data.secondFactorLastStep,
          secondFactorRecovery: data.secondFactorRecovery,
          workDays: data.workDays as any,
        },
        include: { extraDays: true, accessRole: true },
      });
      await this.syncOutbox?.recordUserById(tx, id);
      return user;
    });

    return this.mapUser(updated);
  }

  async delete(id: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.user.delete({ where: { id } });
      await this.syncOutbox?.recordUserDeletion(tx, id);
    });
  }

  private mapUser(u: {
    id: string;
    username: string;
    email: string | null;
    firstName: string;
    lastName: string;
    pinHash: string | null;
    pinLookup: string | null;
    passwordHash: string | null;
    secondFactorSecret: string | null;
    role: import('@prisma/client').UserRole;
    accessRoleId: string | null;
    accessRole?: { id: string; name: string } | null;
    isActive: boolean;
    failedLoginAttempts: number;
    lockoutLevel: number;
    lockedUntil: Date | null;
    lastVisit: Date | null;
    themePreference: string;
    tokenVersion: number;
    createdAt: Date;
    updatedAt: Date;
    workDays?: any[];
    extraDays?: any[];
  }): UserEntity {
    return {
      id: u.id,
      username: u.username,
      email: u.email ?? undefined,
      firstName: u.firstName,
      lastName: u.lastName,
      pinHash: u.pinHash ?? undefined,
      passwordHash: u.passwordHash ?? undefined,
      secondFactorEnabled: Boolean(u.secondFactorSecret),
      role: fromDbRole(u.role),
      accessRoleId: u.accessRoleId ?? undefined,
      accessRoleName: u.accessRole?.name,
      isActive: u.isActive,
      failedLoginAttempts: u.failedLoginAttempts,
      lockoutLevel: u.lockoutLevel,
      lockedUntil: u.lockedUntil ?? undefined,
      lastVisit: u.lastVisit ?? undefined,
      themePreference: u.themePreference,
      tokenVersion: u.tokenVersion,
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
      workDays: u.workDays as string[],
      extraDays: u.extraDays?.map((ed) => ({ date: ed.date, notes: ed.notes })),
    };
  }
}
