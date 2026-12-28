import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  isCloudServer,
  requireSecuritySecret,
} from '../../common/security/security-config';
import {
  buildSecondFactorUri,
  deriveSecondFactorKey,
  findSecondFactorStep,
  generateRecoveryCodes,
  generateSecondFactorSecret,
  hashRecoveryCode,
  openSecondFactorSecret,
  sealSecondFactorSecret,
} from '../../common/security/second-factor';
import { PrismaService } from '../../prisma/prisma.service';
import { SyncStatusService } from '../../sync/services/sync-status.service';
import type {
  DisableSecondFactorDto,
  EnableSecondFactorDto,
} from '../dto/second-factor.dto';
import {
  USERS_REPOSITORY,
  type IUsersRepository,
} from '../interfaces/users.repository';
import { PasswordHasherService } from './password-hasher.service';

@Injectable()
export class SecondFactorService {
  private readonly logger = new Logger(SecondFactorService.name);
  private readonly key: Buffer;

  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly hasher: PasswordHasherService,
    @Inject(USERS_REPOSITORY) private readonly repo: IUsersRepository,
    @Optional() private readonly syncStatus?: SyncStatusService,
  ) {
    this.key = deriveSecondFactorKey(
      requireSecuritySecret(config, 'PIN_PEPPER'),
    );
  }

  /** Entrega una clave nueva. No cambia nada hasta confirmar un código con ella. */
  async prepare(userId: string, currentPassword: string) {
    const user = await this.requirePassword(userId, currentPassword);
    this.assertInactive(user.secondFactorEnabled);
    // Sin conexión se permite: Cuentas avisa después si las claves son distintas.
    if ((await this.syncStatus?.sharesCredentialKey()) === false) {
      throw new ConflictException(
        'La nube no podría pedir este código: su clave interna (PIN_PEPPER) es distinta a la de este servidor. Pide a quien instala el sistema que las iguale.',
      );
    }
    const secret = generateSecondFactorSecret();
    // El nombre incluye "secret" para que la auditoría lo oculte: el enlace contiene la clave.
    return { secret, secretUri: buildSecondFactorUri(secret, user.username) };
  }

  /** Los códigos de recuperación se muestran sólo en esta respuesta. */
  async enable(userId: string, dto: EnableSecondFactorDto) {
    const user = await this.requirePassword(userId, dto.currentPassword);
    this.assertInactive(user.secondFactorEnabled);
    const step = findSecondFactorStep(dto.secret, dto.passcode);
    if (step === null) {
      throw new BadRequestException(
        'El código no coincide. Revisa que la hora del teléfono sea automática y escribe el código actual.',
      );
    }
    const recoveryCodes = generateRecoveryCodes();
    await this.repo.update(userId, {
      secondFactorSecret: sealSecondFactorSecret(dto.secret, userId, this.key),
      secondFactorLastStep: step,
      secondFactorRecovery: recoveryCodes.map((code) =>
        hashRecoveryCode(code, this.key),
      ),
    });
    return { recoveryCodes };
  }

  /**
   * En el servidor del negocio basta la contraseña: así se recupera el acceso si se pierde
   * el teléfono. En la nube también hace falta un código.
   */
  async disable(userId: string, dto: DisableSecondFactorDto) {
    const user = await this.requirePassword(userId, dto.currentPassword);
    if (
      user.secondFactorEnabled &&
      isCloudServer() &&
      !(await this.verify(userId, dto.passcode ?? ''))
    ) {
      throw new BadRequestException('El código del teléfono no es correcto.');
    }
    await this.repo.update(userId, {
      secondFactorSecret: null,
      secondFactorLastStep: null,
      secondFactorRecovery: [],
    });
    return { success: true };
  }

  /** Acepta un código del teléfono o uno de recuperación. Cada uno sirve una sola vez. */
  async verify(userId: string, passcode: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { secondFactorSecret: true },
    });
    if (!user?.secondFactorSecret || !passcode) return false;

    if (!/^\d{6}$/.test(passcode)) {
      const hash = hashRecoveryCode(passcode, this.key);
      const consumed = await this.prisma.$executeRaw`
        UPDATE "User"
        SET "secondFactorRecovery" = array_remove("secondFactorRecovery", ${hash})
        WHERE "id" = ${userId} AND ${hash} = ANY("secondFactorRecovery")
      `;
      return consumed === 1;
    }

    let secret: string;
    try {
      secret = openSecondFactorSecret(
        user.secondFactorSecret,
        userId,
        this.key,
      );
    } catch {
      this.logger.error(
        `No se pudo leer el segundo código de la cuenta ${userId}. Desactívalo en el servidor del negocio y vuelve a activarlo.`,
      );
      return false;
    }
    const step = findSecondFactorStep(secret, passcode);
    if (step === null) return false;
    const consumed = await this.prisma.user.updateMany({
      where: {
        id: userId,
        OR: [
          { secondFactorLastStep: null },
          { secondFactorLastStep: { lt: step } },
        ],
      },
      data: { secondFactorLastStep: step },
    });
    return consumed.count === 1;
  }

  private assertInactive(enabled: boolean | undefined) {
    if (enabled) {
      throw new ConflictException(
        'El código del teléfono ya está activo. Desactívalo antes de configurar otro.',
      );
    }
  }

  private async requirePassword(userId: string, currentPassword: string) {
    const user = await this.repo.findById(userId);
    if (!user) throw new NotFoundException('Usuario no encontrado');
    if (!user.passwordHash) {
      throw new BadRequestException(
        'Tu cuenta no tiene contraseña. Pide que te asignen una en Cuentas.',
      );
    }
    if (!(await this.hasher.verify(currentPassword, user.passwordHash))) {
      throw new UnauthorizedException('La contraseña actual es incorrecta.');
    }
    return user;
  }
}
