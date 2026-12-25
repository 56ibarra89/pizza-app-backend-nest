import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  Optional,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { finalize } from 'rxjs/operators';
import { WriteAuthorityService } from '../../sync/services/write-authority.service';

const SAFE_READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

@Injectable()
export class WriteAuthorityDrainInterceptor implements NestInterceptor {
  constructor(
    @Optional() private readonly writeAuthority?: WriteAuthorityService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (!this.writeAuthority || context.getType() !== 'http') {
      return next.handle();
    }

    const request = context.switchToHttp().getRequest<{
      method?: string;
      originalUrl?: string;
      url?: string;
    }>();
    const method = (request.method ?? 'GET').toUpperCase();
    if (SAFE_READ_METHODS.has(method)) {
      return next.handle();
    }

    const rawPath = (request.originalUrl ?? request.url ?? '/').split('?')[0];
    // Excluir los propios endpoints de control de autoridad y login para no bloquear el drenaje
    if (
      rawPath.startsWith('/contingency') ||
      rawPath.startsWith('/auth') ||
      rawPath.startsWith('/sync/batches') ||
      rawPath.startsWith('/sync/cloud') ||
      rawPath.startsWith('/sync/handover')
    ) {
      return next.handle();
    }

    const release = this.writeAuthority.beginInFlightWrite();
    return next.handle().pipe(finalize(() => release()));
  }
}
