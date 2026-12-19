import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ALLOW_IN_READ_ONLY_QUERY_MODE_KEY } from '../decorators/allow-in-read-only-query-mode.decorator';
import { SyncConfigService } from '../../sync/services/sync-config.service';
import { WriteAuthorityService } from '../../sync/services/write-authority.service';

const SAFE_READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

@Injectable()
export class ReadOnlyQueryModeGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Optional() private readonly syncConfig?: SyncConfigService,
    @Optional() private readonly writeAuthority?: WriteAuthorityService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') {
      return true;
    }

    const request = context.switchToHttp().getRequest<{
      method?: string;
      originalUrl?: string;
      url?: string;
      body?: unknown;
    }>();
    const method = (request.method ?? 'GET').toUpperCase();
    if (SAFE_READ_METHODS.has(method)) {
      return true;
    }

    const explicitlyAllowed =
      this.reflector.getAllAndOverride<boolean>(
        ALLOW_IN_READ_ONLY_QUERY_MODE_KEY,
        [context.getHandler(), context.getClass()],
      ) ?? false;

    if (explicitlyAllowed) {
      return true;
    }

    if (this.writeAuthority) {
      this.writeAuthority.assertHttpWriteAuthorized({
        method,
        path: request.originalUrl ?? request.url ?? '/',
        body: request.body,
      });
      return true;
    }

    const mode = this.syncConfig?.getOperationalMode() ?? 'local';
    if (mode === 'local') {
      return true;
    }

    if (mode === 'read_only_query') {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'SERVER_IN_READ_ONLY_QUERY_MODE',
        message:
          'Este servidor está en modo de consulta (solo lectura) y rechaza escrituras operativas de negocio.',
      });
    }

    throw new ForbiddenException({
      statusCode: 403,
      code: 'SERVER_FENCED_OR_IN_RECOVERY',
      message:
        'Este servidor no posee autoridad de escritura activa en este momento.',
    });
  }
}
