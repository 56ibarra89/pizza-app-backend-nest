import {
  ConflictException,
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
  HttpException,
  Logger,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { MailerService } from '@nestjs-modules/mailer';
import { JwtService } from '@nestjs/jwt';
import { Prisma, UserRole as DbUserRole, WeekDay } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  USERS_REPOSITORY,
  type IUsersRepository,
} from '../interfaces/users.repository';
import type { CreateUserDto } from '../dto/create-user.dto';
import type { UpdateUserDto } from '../dto/update-user.dto';
import { PasswordHasherService } from './password-hasher.service';
import { UserRoleDto } from '../dto/user-role.dto';
import { SecondFactorService } from './second-factor.service';
import { isCloudServer } from '../../common/security/security-config';
import { UserLockoutService } from './user-lockout.service';
import { PasswordResetEmailService } from './password-reset-email.service';
import { PinHasherService } from '../../common/security/pin-hasher.service';
import type { UserSecurityReviewDto } from '../dto/user-security-review.dto';
import type { UpdateOwnProfileDto } from '../dto/update-own-profile.dto';
import { PinAttemptService } from '../../common/security/pin-attempt.service';
import { createHash } from 'node:crypto';
import { AccessControlService } from '../../access-control/access-control.service';
import { fromDbRole } from '../mappers/user-role.mapper';
import {
  SECURITY_SOCKETS_REVALIDATE_EVENT,
  type SecuritySocketsRevalidateEvent,
} from '../../common';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface';
import { getBusinessDayBounds } from '../../common/time/business-time.util';
import { SyncOutboxWriterService } from '../../sync/services/sync-outbox-writer.service';
import { SyncStatusService } from '../../sync/services/sync-status.service';

interface PasswordResetJwtPayload {
  sub: string;
  tokenVersion: number;
  type: 'password_reset';
}

interface SessionRefreshJwtPayload {
  sub: string;
  tokenVersion: number;
  type: 'access' | 'refresh';
  exp?: number;
}

const MAX_EXPIRED_ACCESS_TOKEN_REFRESH_GRACE_MS = 24 * 60 * 60 * 1000;

function isPasswordResetJwtPayload(
  payload: unknown,
): payload is PasswordResetJwtPayload {
  if (typeof payload !== 'object' || payload === null) return false;
  const candidate = payload as Record<string, unknown>;
  return (
    candidate.type === 'password_reset' &&
    typeof candidate.sub === 'string' &&
    Number.isInteger(candidate.tokenVersion)
  );
}

function isSessionRefreshJwtPayload(
  payload: unknown,
): payload is SessionRefreshJwtPayload {
  if (typeof payload !== 'object' || payload === null) return false;
  const candidate = payload as Record<string, unknown>;
  return (
    (candidate.type === 'access' || candidate.type === 'refresh') &&
    typeof candidate.sub === 'string' &&
    candidate.sub.trim().length > 0 &&
    Number.isInteger(candidate.tokenVersion)
  );
}

function securityScope(kind: string, source: string): string {
  const digest = createHash('sha256').update(source).digest('hex');
  return `${kind}:${digest}`;
}

function isWeekDay(value: string): value is WeekDay {
  return Object.values(WeekDay).some((day) => day === value);
}

async function waitForMinimumDuration(startedAt: number, minimumMs = 300) {
  const remaining = minimumMs - (Date.now() - startedAt);
  if (remaining > 0) {
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @Inject(USERS_REPOSITORY) private readonly repo: IUsersRepository,
    private readonly hasher: PasswordHasherService,
    private readonly lockoutService: UserLockoutService,
    private readonly passwordResetEmailService: PasswordResetEmailService,
    private readonly mailerService: MailerService,
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    private readonly pinHasher: PinHasherService,
    private readonly authAttempts: PinAttemptService,
    private readonly accessControl: AccessControlService,
    @Optional() private readonly eventEmitter?: EventEmitter2,
    @Optional() private readonly syncOutbox?: SyncOutboxWriterService,
    @Optional() private readonly secondFactor?: SecondFactorService,
    @Optional() private readonly syncStatus?: SyncStatusService,
  ) {}

  private emitSocketRevalidation(
    payload: SecuritySocketsRevalidateEvent,
  ): void {
    this.eventEmitter?.emit(SECURITY_SOCKETS_REVALIDATE_EVENT, payload);
  }

  getAll() {
    return this.repo.getAll();
  }
  getAvailableDrivers(date: string) {
    return this.repo.getAvailableDrivers(date);
  }

  async getActiveWaiters() {
    return this.prisma.user.findMany({
      where: { role: DbUserRole.MESERO, isActive: true },
      select: { id: true, username: true, firstName: true, lastName: true },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { username: 'asc' }],
    });
  }

  async getById(id: string) {
    const found = await this.repo.findById(id);
    if (!found) throw new NotFoundException('Usuario no encontrado');
    return found;
  }

  async getByUsername(username: string) {
    const found = await this.repo.findByUsername(username.toLowerCase());
    if (!found) throw new NotFoundException('Usuario no encontrado');
    return found;
  }

  async create(dto: CreateUserDto, actor?: AuthenticatedUser) {
    const accessRole = dto.accessRoleId
      ? await this.prisma.accessRole.findUnique({
          where: { id: dto.accessRoleId },
        })
      : await this.prisma.accessRole.findUnique({ where: { code: dto.role } });
    if (!accessRole || !accessRole.isActive) {
      throw new BadRequestException(
        'El rol seleccionado no existe o está inactivo.',
      );
    }
    const [passwordHash, pinHash] = await Promise.all([
      dto.password
        ? this.hasher.hash(dto.password)
        : Promise.resolve(undefined),
      this.pinHasher.hash(dto.pin),
    ]);
    try {
      const created = await this.repo.create({
        username: dto.username.toLowerCase(),
        email: dto.email ? dto.email.toLowerCase() : undefined,
        firstName: dto.firstName,
        lastName: dto.lastName,
        pinHash,
        pinLookup: this.pinHasher.lookup(dto.pin),
        passwordHash,
        role: fromDbRole(accessRole.baseRole),
        accessRoleId: accessRole.id,
        isActive: dto.isActive ?? true,
        workDays: dto.workDays,
      });
      await this.auditAccessChange(actor, 'USER_CREATED', {
        userId: created.id,
        username: created.username,
        accessRoleId: created.accessRoleId,
      });
      return created;
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        throw new ConflictException('Usuario/email/pin ya existe');
      }
      throw e;
    }
  }

  async update(id: string, dto: UpdateUserDto, actor?: AuthenticatedUser) {
    const current = await this.repo.findById(id);
    if (!current) throw new NotFoundException('Usuario no encontrado');
    const accessRole = dto.accessRoleId
      ? await this.prisma.accessRole.findUnique({
          where: { id: dto.accessRoleId },
        })
      : dto.role
        ? await this.prisma.accessRole.findUnique({ where: { code: dto.role } })
        : null;
    if (
      (dto.accessRoleId || dto.role) &&
      (!accessRole || !accessRole.isActive)
    ) {
      throw new BadRequestException(
        'El rol seleccionado no existe o está inactivo.',
      );
    }
    const nextRole = accessRole ? fromDbRole(accessRole.baseRole) : dto.role;
    const systemAdminRole = await this.prisma.accessRole.findUnique({
      where: { code: 'admin' },
      select: { id: true },
    });
    const nextAccessRoleId = accessRole?.id ?? current.accessRoleId;
    if (
      systemAdminRole &&
      current.accessRoleId === systemAdminRole.id &&
      (nextAccessRoleId !== systemAdminRole.id || dto.isActive === false)
    ) {
      const activeAdmins = await this.prisma.user.count({
        where: { accessRoleId: systemAdminRole.id, isActive: true },
      });
      if (activeAdmins <= 1) {
        throw new ConflictException(
          'No se puede desactivar o cambiar el rol del último administrador activo.',
        );
      }
    }
    const [passwordHash, pinHash] = await Promise.all([
      dto.password !== undefined
        ? this.hasher.hash(dto.password)
        : Promise.resolve(undefined),
      dto.pin !== undefined
        ? this.pinHasher.hash(dto.pin)
        : Promise.resolve(undefined),
    ]);
    const revokesSessions =
      dto.password !== undefined ||
      dto.pin !== undefined ||
      dto.role !== undefined ||
      dto.accessRoleId !== undefined ||
      dto.isActive === false;

    try {
      const updated = await this.repo.update(id, {
        username: dto.username ? dto.username.toLowerCase() : undefined,
        email:
          dto.email === undefined
            ? undefined
            : dto.email
              ? dto.email.toLowerCase()
              : null,
        firstName: dto.firstName,
        lastName: dto.lastName,
        pinHash,
        pinLookup: dto.pin ? this.pinHasher.lookup(dto.pin) : undefined,
        passwordHash: passwordHash !== undefined ? passwordHash : undefined,
        role: nextRole,
        accessRoleId: accessRole?.id,
        isActive: dto.isActive,
        themePreference: dto.themePreference,
        workDays: dto.workDays,
        tokenVersion: revokesSessions ? current.tokenVersion + 1 : undefined,
      });
      await this.auditAccessChange(actor, 'USER_UPDATED', {
        userId: id,
        previousAccessRoleId: current.accessRoleId,
        accessRoleId: updated.accessRoleId,
        active: updated.isActive,
      });
      if (
        revokesSessions ||
        dto.isActive === false ||
        updated.accessRoleId !== current.accessRoleId
      ) {
        this.emitSocketRevalidation({ userId: id });
      }
      return updated;
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        throw new ConflictException('Usuario/email/pin ya existe');
      }
      throw e;
    }
  }

  async updateOwnProfile(id: string, dto: UpdateOwnProfileDto) {
    const current = await this.repo.findById(id);
    if (!current) throw new NotFoundException('Usuario no encontrado');

    const changesCredential =
      dto.password !== undefined || dto.pin !== undefined;
    if (changesCredential) {
      if (!dto.currentPassword || !current.passwordHash) {
        throw new UnauthorizedException(
          'La contraseña actual es obligatoria para cambiar credenciales.',
        );
      }
      const validPassword = await this.hasher.verify(
        dto.currentPassword,
        current.passwordHash,
      );
      if (!validPassword) {
        throw new UnauthorizedException('La contraseña actual es incorrecta.');
      }
    }

    const [passwordHash, pinHash] = await Promise.all([
      dto.password
        ? this.hasher.hash(dto.password)
        : Promise.resolve(undefined),
      dto.pin ? this.pinHasher.hash(dto.pin) : Promise.resolve(undefined),
    ]);

    try {
      const updated = await this.repo.update(id, {
        username: dto.username?.toLowerCase(),
        email:
          dto.email === undefined
            ? undefined
            : dto.email
              ? dto.email.toLowerCase()
              : null,
        firstName: dto.firstName,
        lastName: dto.lastName,
        themePreference: dto.themePreference,
        passwordHash,
        pinHash,
        pinLookup: dto.pin ? this.pinHasher.lookup(dto.pin) : undefined,
        tokenVersion: changesCredential ? current.tokenVersion + 1 : undefined,
      });
      if (changesCredential) {
        this.emitSocketRevalidation({ userId: id });
      }
      return updated;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('Usuario/email/pin ya existe');
      }
      throw error;
    }
  }

  async delete(id: string, actor?: AuthenticatedUser) {
    const user = await this.repo.findById(id);
    if (!user) throw new NotFoundException('Usuario no encontrado');
    const systemAdminRole = await this.prisma.accessRole.findUnique({
      where: { code: 'admin' },
      select: { id: true },
    });
    if (
      user.isActive &&
      systemAdminRole &&
      user.accessRoleId === systemAdminRole.id
    ) {
      const activeAdmins = await this.prisma.user.count({
        where: { accessRoleId: systemAdminRole.id, isActive: true },
      });
      if (activeAdmins <= 1) {
        throw new ConflictException(
          'No se puede desactivar al último administrador activo.',
        );
      }
    }
    const updated = await this.repo.update(id, {
      isActive: false,
      tokenVersion: user.tokenVersion + 1,
    });
    await this.auditAccessChange(actor, 'USER_DEACTIVATED', {
      userId: id,
      username: user.username,
    });
    this.emitSocketRevalidation({ userId: id });
    return updated;
  }

  async unlockUser(id: string) {
    const user = await this.repo.findById(id);
    if (!user) throw new NotFoundException('Usuario no encontrado');
    return await this.repo.update(id, {
      failedLoginAttempts: 0,
      lockoutLevel: 0,
      lockedUntil: null,
    });
  }

  /** Riesgos de las cuentas y de la base que sólo un administrador puede corregir. */
  async getSecurityReview(): Promise<UserSecurityReviewDto> {
    const initialPin = process.env.SEED_ADMIN_PIN?.trim();
    const [users, databaseRole, sharesCredentialKey] = await Promise.all([
      this.prisma.user.findMany({
        where: { isActive: true },
        select: {
          username: true,
          role: true,
          pinLookup: true,
          passwordHash: true,
          secondFactorSecret: true,
        },
        orderBy: { username: 'asc' },
      }),
      this.prisma.$queryRaw<
        { rolsuper: boolean }[]
      >`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`,
      this.syncStatus?.sharesCredentialKey(),
    ]);
    const initialLookup = initialPin
      ? this.pinHasher.lookup(initialPin)
      : undefined;
    return {
      activeUsers: users.length,
      activeAdmins: users.filter((user) => user.role === 'ADMIN').length,
      usersWithoutPassword: users
        .filter((user) => !user.passwordHash)
        .map((user) => user.username),
      adminsWithoutSecondFactor: users
        .filter((user) => user.role === 'ADMIN' && !user.secondFactorSecret)
        .map((user) => user.username),
      cloudKeyMismatch: sharesCredentialKey === false,
      initialPinInUse:
        initialLookup !== undefined &&
        users.some((user) => user.pinLookup === initialLookup),
      databaseSuperuser: databaseRole[0]?.rolsuper === true,
    };
  }

  async loginWithPassword(params: {
    identifier: string;
    password: string;
    passcode?: string;
    source?: string;
  }): Promise<{
    success: boolean;
    secondFactorRequired?: boolean;
    username?: string;
    role?: UserRoleDto;
    email?: string;
    firstName?: string;
    lastName?: string;
    access_token?: string;
    refresh_token?: string;
    themePreference?: string;
    accessRoleId?: string;
    accessRoleName?: string;
    permissions?: string[];
  }> {
    const idLower = params.identifier.toLowerCase();
    const sourceScope = securityScope(
      'password-source',
      params.source || 'unknown',
    );
    await this.authAttempts.assertAllowed(sourceScope);

    const user = await this.repo.findByIdentifier(idLower);

    if (!user || !user.isActive) {
      await this.hasher.hash(params.password);
      await this.authAttempts.registerFailure(sourceScope);
      return { success: false };
    }

    this.lockoutService.assertCanAuthenticate(user);

    if (!user.passwordHash) {
      await this.hasher.hash(params.password);
      await this.authAttempts.registerFailure(sourceScope);
      return { success: false };
    }

    const ok = await this.hasher.verify(params.password, user.passwordHash);
    if (!ok) {
      await Promise.all([
        this.repo.registerFailedLoginAttempt(user.id),
        this.authAttempts.registerFailure(sourceScope),
      ]);
      return { success: false };
    }

    if (user.secondFactorEnabled && isCloudServer()) {
      // Pedir el código no reinicia los intentos fallidos: eso sólo lo hace una entrada completa.
      if (!params.passcode) {
        return { success: false, secondFactorRequired: true };
      }
      if (!(await this.secondFactor?.verify(user.id, params.passcode))) {
        await Promise.all([
          this.repo.registerFailedLoginAttempt(user.id),
          this.authAttempts.registerFailure(sourceScope),
        ]);
        return { success: false, secondFactorRequired: true };
      }
    }

    await Promise.all([
      this.repo.registerSuccessfulLogin(user.id),
      this.authAttempts.registerSuccess(sourceScope),
    ]);
    const access_token = this.jwtService.sign({
      sub: user.id,
      tokenVersion: user.tokenVersion,
      type: 'access',
    });
    const refresh_token = this.jwtService.sign(
      {
        sub: user.id,
        tokenVersion: user.tokenVersion,
        type: 'refresh',
      },
      { expiresIn: '7d' },
    );
    const authorization = await this.accessControl.authorizationForUser(
      user.id,
    );
    return {
      success: true,
      username: user.username,
      role: user.role,
      email: user.email ?? undefined,
      firstName: user.firstName,
      lastName: user.lastName,
      access_token,
      refresh_token,
      themePreference: user.themePreference,
      ...authorization,
    };
  }

  async loginWithPin(
    pin: string,
    source = 'unknown',
  ): Promise<{
    username: string;
    role: UserRoleDto;
    firstName: string;
    lastName: string;
    access_token: string;
    refresh_token?: string;
    themePreference: string;
    accessRoleId?: string;
    accessRoleName?: string;
    permissions: string[];
  } | null> {
    const user = await this.repo.findByPin(pin, {
      attemptScopes: [securityScope('pin-source-v2', source)],
      exposeLockout: true,
    });
    if (!user) return null;

    this.lockoutService.assertCanAuthenticate(user);

    await this.repo.registerSuccessfulLogin(user.id);
    const access_token = this.jwtService.sign({
      sub: user.id,
      tokenVersion: user.tokenVersion,
      type: 'access',
    });
    const refresh_token = this.jwtService.sign(
      {
        sub: user.id,
        tokenVersion: user.tokenVersion,
        type: 'refresh',
      },
      { expiresIn: '7d' },
    );
    const authorization = await this.accessControl.authorizationForUser(
      user.id,
    );
    return {
      username: user.username,
      role: user.role,
      firstName: user.firstName,
      lastName: user.lastName,
      access_token,
      refresh_token,
      themePreference: user.themePreference,
      ...authorization,
    };
  }

  async refreshToken(userId: string): Promise<{ access_token: string }> {
    const user = await this.repo.findById(userId);
    if (!user || !user.isActive) {
      throw new UnauthorizedException('Usuario inactivo o no existe');
    }
    this.lockoutService.assertCanAuthenticate(user);
    const access_token = this.jwtService.sign({
      sub: user.id,
      tokenVersion: user.tokenVersion,
      type: 'access',
    });
    return { access_token };
  }

  async refreshSessionToken(
    rawToken?: string,
  ): Promise<{ access_token: string; refresh_token: string }> {
    const trimmed = rawToken?.trim();
    if (!trimmed) {
      throw new UnauthorizedException(
        'Acceso denegado: Token de renovación requerido',
      );
    }

    let payload: unknown;
    try {
      payload = this.jwtService.verify(trimmed, { ignoreExpiration: true });
    } catch {
      throw new UnauthorizedException(
        'Acceso denegado: Token inválido o malformado',
      );
    }

    if (!isSessionRefreshJwtPayload(payload)) {
      throw new UnauthorizedException('Token no válido para renovar la sesión');
    }

    const nowMs = Date.now();
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      throw new UnauthorizedException(
        'Token sin marca de expiración verificable',
      );
    }

    const expiresAtMs = payload.exp * 1000;
    if (payload.type === 'refresh') {
      if (expiresAtMs <= nowMs) {
        throw new UnauthorizedException(
          'La credencial de renovación ha expirado. Inicia sesión nuevamente.',
        );
      }
    } else if (
      nowMs - expiresAtMs >
      MAX_EXPIRED_ACCESS_TOKEN_REFRESH_GRACE_MS
    ) {
      throw new UnauthorizedException(
        'La ventana de renovación de sesión ha expirado. Inicia sesión nuevamente.',
      );
    }

    const user = await this.repo.findById(payload.sub);
    if (!user || !user.isActive) {
      throw new UnauthorizedException('Usuario inactivo o no existe');
    }
    if (user.tokenVersion !== payload.tokenVersion) {
      throw new UnauthorizedException(
        'La sesión ha sido revocada en este dispositivo.',
      );
    }
    this.lockoutService.assertCanAuthenticate(user);

    const access_token = this.jwtService.sign({
      sub: user.id,
      tokenVersion: user.tokenVersion,
      type: 'access',
    });
    const refresh_token = this.jwtService.sign(
      {
        sub: user.id,
        tokenVersion: user.tokenVersion,
        type: 'refresh',
      },
      { expiresIn: '7d' },
    );

    return { access_token, refresh_token };
  }

  async requestPasswordReset(identifier: string, source = 'unknown') {
    const startedAt = Date.now();
    const genericResponse = {
      success: true,
      message:
        'Si el usuario o correo es válido y cumple los requisitos, se enviarán las instrucciones.',
    };
    const sourceScope = securityScope('reset-source', source);
    await this.authAttempts.assertAllowed(sourceScope);
    await this.authAttempts.registerFailure(sourceScope);

    const frontendUrl = this.getPasswordResetFrontendUrl();
    if (!frontendUrl) {
      this.logger.error('Recuperación de contraseña no disponible: revisa FRONTEND_URL y la configuración SMTP.');
      await waitForMinimumDuration(startedAt);
      return genericResponse;
    }

    const idLower = identifier.toLowerCase();
    const user = await this.repo.findByIdentifier(idLower);

    if (
      !user ||
      !user.isActive ||
      user.role !== UserRoleDto.admin ||
      !user.email
    ) {
      await waitForMinimumDuration(startedAt);
      return genericResponse;
    }

    const resetWindowStart = new Date(Date.now() - 15 * 60_000);
    const reservedAt = new Date();
    const reservation = await this.prisma.user.updateMany({
      where: {
        id: user.id,
        OR: [
          { passwordResetRequestedAt: null },
          { passwordResetRequestedAt: { lte: resetWindowStart } },
        ],
      },
      data: { passwordResetRequestedAt: reservedAt },
    });
    if (reservation.count !== 1) {
      await waitForMinimumDuration(startedAt);
      return genericResponse;
    }

    const token = this.jwtService.sign(
      { sub: user.id, tokenVersion: user.tokenVersion, type: 'password_reset' },
      { expiresIn: '15m' },
    );
    const resetLink = `${frontendUrl}/#/reset-password?token=${token}`;

    const email = this.passwordResetEmailService.buildResetMail(
      user.firstName,
      resetLink,
    );

    void this.mailerService
      .sendMail({
        to: user.email,
        subject: email.subject,
        text: email.text,
        html: email.html,
      })
      .catch(async () => {
        this.logger.error('No se pudo enviar un correo de recuperación; revisa el proveedor SMTP.');
        try {
          await this.prisma.user.updateMany({
            where: { id: user.id, passwordResetRequestedAt: reservedAt },
            data: { passwordResetRequestedAt: null },
          });
        } catch {
          this.logger.error('No se pudo liberar el plazo de solicitud de recuperación.');
        }
      });
    await waitForMinimumDuration(startedAt);
    return genericResponse;
  }

  async resetPassword(token: string, newPassword: string) {
    try {
      const payload: unknown = this.jwtService.verify(token);
      if (!isPasswordResetJwtPayload(payload)) {
        throw new UnauthorizedException(
          'Token no válido para restablecimiento de contraseña.',
        );
      }
      const userId = payload.sub;

      const hashedPassword = await this.hasher.hash(newPassword);
      await this.runWithUserSync(userId, async (tx) => {
        const consumed = await tx.user.updateMany({
          where: {
            id: userId,
            isActive: true,
            tokenVersion: payload.tokenVersion,
          },
          data: {
            passwordHash: hashedPassword,
            tokenVersion: { increment: 1 },
            failedLoginAttempts: 0,
            lockoutLevel: 0,
            lockedUntil: null,
            passwordResetRequestedAt: null,
          },
        });
        if (consumed.count !== 1) {
          throw new UnauthorizedException(
            'El enlace de restablecimiento ya fue utilizado o dejó de ser válido.',
          );
        }
      });

      this.emitSocketRevalidation({ userId });
      void this.notifyPasswordChanged(userId);
      return { success: true, message: 'Contraseña actualizada exitosamente' };
    } catch (error: unknown) {
      if (error instanceof HttpException) throw error;
      throw new UnauthorizedException(
        'Enlace inválido o expirado. Solicita uno nuevo.',
      );
    }
  }

  private getPasswordResetFrontendUrl(): string | null {
    const required = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS'];
    if (required.some((name) => !process.env[name]?.trim())) return null;
    const port = Number(process.env.SMTP_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const configured = process.env.FRONTEND_URL?.trim() ||
      (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:5173');
    try {
      const url = new URL(configured);
      if (url.username || url.password || url.search || url.hash) return null;
      if (url.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) return null;
      return url.toString().replace(/\/$/, '');
    } catch {
      return null;
    }
  }

  private async notifyPasswordChanged(userId: string): Promise<void> {
    try {
      const user = await this.repo.findById(userId);
      if (!user?.email) return;
      const email = this.passwordResetEmailService.buildChangedMail();
      await this.mailerService.sendMail({ to: user.email, ...email });
    } catch {
      this.logger.error('No se pudo enviar la notificación de cambio de contraseña.');
    }
  }

  async revokeAllTokens(userId: string) {
    const user = await this.repo.findById(userId);
    if (!user) throw new NotFoundException('Usuario no encontrado');

    const updated = await this.repo.incrementTokenVersion(userId);
    this.emitSocketRevalidation({ userId });
    return updated;
  }

  async addExtraDay(userId: string, date: string, notes?: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new BadRequestException(
        'La fecha debe usar el formato YYYY-MM-DD.',
      );
    }
    const parsedDate = new Date(`${date}T00:00:00.000Z`);
    if (
      Number.isNaN(parsedDate.getTime()) ||
      parsedDate.toISOString().slice(0, 10) !== date
    ) {
      throw new BadRequestException('La fecha indicada no existe.');
    }

    const user = await this.repo.findById(userId);
    if (!user) throw new NotFoundException('User not found');

    await this.runWithUserSync(userId, (tx) =>
      tx.userExtraDay.upsert({
        where: {
          userId_date: {
            userId,
            date: parsedDate,
          },
        },
        create: {
          userId,
          date: parsedDate,
          notes,
        },
        update: {
          notes,
        },
      }),
    );

    return { success: true };
  }

  async removeExtraDay(userId: string, date: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new BadRequestException(
        'La fecha debe usar el formato YYYY-MM-DD.',
      );
    }
    const parsedDate = new Date(`${date}T00:00:00.000Z`);
    if (
      Number.isNaN(parsedDate.getTime()) ||
      parsedDate.toISOString().slice(0, 10) !== date
    ) {
      throw new BadRequestException('La fecha indicada no existe.');
    }

    try {
      await this.runWithUserSync(userId, (tx) =>
        tx.userExtraDay.delete({
          where: {
            userId_date: {
              userId,
              date: parsedDate,
            },
          },
        }),
      );
    } catch (error) {
      if (
        !(
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2025'
        )
      ) {
        throw error;
      }
    }

    return { success: true };
  }

  async getDeliveryStats(dateStr: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      throw new BadRequestException(
        'La fecha debe usar el formato YYYY-MM-DD.',
      );
    }
    let startOfDay: Date;
    let endOfDay: Date;
    try {
      const bounds = getBusinessDayBounds(dateStr);
      startOfDay = bounds.startOfDay;
      endOfDay = bounds.endOfDay;
    } catch {
      throw new BadRequestException(
        'La fecha debe usar el formato YYYY-MM-DD.',
      );
    }

    const includeActive = endOfDay.getTime() >= Date.now() - 60_000;
    const stats = await this.prisma.order.groupBy({
      by: ['driverId'],
      where: {
        driverId: { not: null },
        orderType: 'DELIVERY',
        status: { not: 'CANCELLED' },
        OR: [
          { createdAt: { gte: startOfDay, lte: endOfDay } },
          { paidAt: { gte: startOfDay, lte: endOfDay } },
          ...(includeActive
            ? [{ status: { notIn: ['PAID' as const, 'CANCELLED' as const] } }]
            : []),
        ],
      },
      _count: {
        id: true,
      },
    });

    return stats.map((s) => ({
      userId: s.driverId,
      todayDeliveries:
        typeof s._count === 'object' && s._count ? (s._count.id ?? 0) : 0,
    }));
  }

  async getWaiterZones(userId: string) {
    const assignments = await this.prisma.waiterZoneAssignment.findMany({
      where: { userId },
    });
    return assignments.map((a) => ({ day: a.day, floor: a.floor }));
  }

  async updateWaiterZones(
    userId: string,
    zones: { day: string; floor: number }[],
  ) {
    const normalizedZones = zones.map((zone) => {
      const day = zone.day.trim().toUpperCase();
      if (!isWeekDay(day)) {
        throw new BadRequestException(`Día de semana inválido: ${zone.day}`);
      }
      return { ...zone, day };
    });

    await this.prisma.$transaction(async (tx) => {
      await tx.waiterZoneAssignment.deleteMany({
        where: { userId },
      });
      if (normalizedZones.length > 0) {
        await tx.waiterZoneAssignment.createMany({
          data: normalizedZones.map((z) => ({
            userId,
            day: z.day,
            floor: z.floor,
          })),
        });
      }
      await this.syncOutbox?.recordUserById(tx, userId);
    });
    return { success: true };
  }

  private async runWithUserSync(
    userId: string,
    work: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ): Promise<void> {
    if (!this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      await work(this.prisma);
      return;
    }
    await this.prisma.$transaction(async (tx) => {
      await work(tx);
      await this.syncOutbox?.recordUserById(tx, userId);
    });
  }

  private async auditAccessChange(
    actor: AuthenticatedUser | undefined,
    action: string,
    details: unknown,
  ) {
    if (!actor) return;
    await this.prisma.systemLog.create({
      data: {
        userId: actor.id,
        user: actor.username,
        role: actor.accessRoleName || actor.role,
        action,
        details: JSON.stringify(details),
      },
    });
  }
}
