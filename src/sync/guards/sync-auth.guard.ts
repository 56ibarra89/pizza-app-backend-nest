import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { SyncConfigService } from '../services/sync-config.service';

@Injectable()
export class SyncAuthGuard implements CanActivate {
  constructor(private readonly syncConfig: SyncConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const expectedToken = this.syncConfig.getSharedToken();
    if (!expectedToken) {
      throw new ServiceUnavailableException(
        'La recepción de sincronización no está configurada en este servidor.',
      );
    }
    if (!this.syncConfig.isReceiverEnabled()) {
      throw new ForbiddenException(
        'Este servidor no tiene habilitada la recepción de lotes de sincronización.',
      );
    }

    const req = context.switchToHttp().getRequest<Request>();
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Falta credencial de sincronización.');
    }

    const providedToken = authHeader.slice('Bearer '.length).trim();
    if (!providedToken) {
      throw new UnauthorizedException('Credencial de sincronización vacía.');
    }

    const expectedDigest = createHash('sha256').update(expectedToken).digest();
    const providedDigest = createHash('sha256').update(providedToken).digest();

    if (!timingSafeEqual(expectedDigest, providedDigest)) {
      throw new UnauthorizedException('Credencial de sincronización inválida.');
    }

    return true;
  }
}
