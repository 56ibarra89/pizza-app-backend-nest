import {
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { isPinLoginEnabled } from '../../common/security/security-config';

/**
 * Seis dígitos no bastan para una puerta abierta a internet. En la nube el PIN sólo confirma
 * autorizaciones de un responsable dentro de una sesión ya abierta con contraseña.
 */
@Injectable()
export class PinLoginGuard extends AuthGuard('jwt') {
  canActivate(context: ExecutionContext) {
    return isPinLoginEnabled() || super.canActivate(context);
  }

  handleRequest<TUser>(err: unknown, user: TUser | false): TUser {
    if (err || !user) {
      throw new ForbiddenException(
        'En la nube se entra con usuario y contraseña. El PIN sólo funciona en el servidor del negocio.',
      );
    }
    return user;
  }
}
