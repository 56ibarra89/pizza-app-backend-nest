import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { catchError, concatMap, from, Observable, throwError } from 'rxjs';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface';
import { toAuditJson } from './audit-value.util';
import {
  AuditSnapshotService,
  type AuditSnapshot,
} from './audit-snapshot.service';
import { AuditWriteQueueService } from './audit-write-queue.service';
import {
  catalogChanges,
  catalogFailure,
  catalogSummary,
  resolveCatalogTarget,
  type CatalogAuditChange,
  type CatalogRecord,
  type CatalogTarget,
} from './catalog-audit';
import {
  compactOrderAuditSnapshot,
  operationalOrderAuditFields,
} from './order-audit-fields';

type AuthenticatedRequest = Request & { user?: AuthenticatedUser };
type Snapshot = AuditSnapshot & { catalog?: CatalogRecord };

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const NON_ENTITY_SEGMENTS = new Set(['api', 'v1', 'v2']);

function cleanSegment(segment: string): string {
  return segment.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
}

function getRouteSegments(request: Request): string[] {
  return request.originalUrl
    .split('?')[0]
    .split('/')
    .map(cleanSegment)
    .filter(Boolean)
    .filter((segment) => !NON_ENTITY_SEGMENTS.has(segment));
}

function isIdentifier(segment: string): boolean {
  return /^\d+$/.test(segment) || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(segment);
}

function resolveOperation(
  method: string,
  segments: string[],
  params: Record<string, unknown>,
): string {
  if (method === 'DELETE') return 'DELETE';
  if (method === 'PUT' || method === 'PATCH') return 'UPDATE';

  const paramValues = new Set(
    Object.values(params).map((value) => cleanSegment(String(value))),
  );
  const lastStaticSegment = [...segments]
    .reverse()
    .find((segment) => !isIdentifier(segment) && !paramValues.has(segment));
  if (lastStaticSegment && lastStaticSegment !== segments[0]) {
    return lastStaticSegment.replace(/-/g, '_').toUpperCase();
  }
  return 'CREATE';
}

function resolveEntityId(
  request: AuthenticatedRequest,
  responseBody?: unknown,
  created = false,
): string | undefined {
  const params = request.params as Record<string, unknown>;
  // Al crear, los parámetros identifican al padre: /categories/:id/extras.
  const preferredParam = (
    created ? [] : ['id', 'orderId', 'userId', 'productId', 'shiftId']
  )
    .map((key) => params?.[key])
    .find((value) => typeof value === 'string' || typeof value === 'number');
  if (preferredParam !== undefined) return String(preferredParam);

  if (
    responseBody &&
    typeof responseBody === 'object' &&
    !Array.isArray(responseBody)
  ) {
    const id = (responseBody as Record<string, unknown>).id;
    if (typeof id === 'string' || typeof id === 'number') return String(id);
  }

  const bodyId = (request.body as Record<string, unknown> | undefined)?.id;
  return typeof bodyId === 'string' || typeof bodyId === 'number'
    ? String(bodyId)
    : undefined;
}

function resolveIp(request: Request): string | undefined {
  const forwarded = request.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') return forwarded.split(',')[0].trim();
  if (Array.isArray(forwarded)) return forwarded[0];
  return request.ip || request.socket.remoteAddress;
}

/** Las validaciones guardan el motivo en la respuesta, no en el mensaje. */
function failureReason(error: unknown): string {
  if (!(error instanceof HttpException)) return 'error interno';
  const response = error.getResponse();
  const message =
    typeof response === 'object' && 'message' in response
      ? response.message
      : response;
  if (Array.isArray(message)) return message.join('; ');
  return typeof message === 'string' ? message : error.message;
}

@Injectable()
export class AutomaticAuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AutomaticAuditInterceptor.name);

  constructor(
    private readonly auditQueue: AuditWriteQueueService,
    private readonly snapshots: AuditSnapshotService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();

    const http = context.switchToHttp();
    const request = http.getRequest<AuthenticatedRequest>();
    const response = http.getResponse<Response>();
    const method = request.method.toUpperCase();
    const segments = getRouteSegments(request);
    const module = segments[0];

    if (
      !MUTATING_METHODS.has(method) ||
      !request.user ||
      !module ||
      module === 'system-logs'
    ) {
      return next.handle();
    }

    const startedAt = Date.now();
    const requestBody = request.body as unknown;
    const orderCommand =
      module === 'orders' && method === 'PATCH' ? segments[2] : undefined;
    const orderFields = operationalOrderAuditFields(orderCommand, requestBody);
    const serializeSnapshot = (value: unknown) =>
      toAuditJson(
        compactOrderAuditSnapshot(
          value,
          orderFields,
          orderCommand,
          requestBody,
        ),
      );
    const requestIdHeader = request.headers['x-request-id'];
    const requestId =
      (Array.isArray(requestIdHeader)
        ? requestIdHeader[0]
        : requestIdHeader
      )?.slice(0, 120) || randomUUID();
    const operation = resolveOperation(method, segments, request.params);
    const action = `${module.replace(/-/g, '_').toUpperCase()}_${operation}`;
    const route = request.originalUrl.split('?')[0];
    const sourceHeader = request.headers['x-audit-source'];
    const source =
      (Array.isArray(sourceHeader) ? sourceHeader[0] : sourceHeader)
        ?.slice(0, 40)
        .toUpperCase() || 'API';

    response.setHeader('X-Request-Id', requestId);

    const catalogTarget =
      module === 'products'
        ? resolveCatalogTarget(method, segments, request.params)
        : undefined;
    const snapshot$: Promise<Snapshot> = catalogTarget
      ? this.snapshots
          .captureCatalog(catalogTarget, catalogTarget.id)
          .then((catalog) => ({
            entity: catalogTarget.entity,
            entityId: catalogTarget.id,
            before: catalog?.row,
            catalog,
          }))
      : this.snapshots.capture(
          module,
          segments,
          request.params,
          operation !== 'CREATE',
        );

    return from(snapshot$).pipe(
      concatMap((snapshot) =>
        next.handle().pipe(
          concatMap(async (responseBody: unknown) => {
            const entityId =
              snapshot.entityId ??
              resolveEntityId(request, responseBody, Boolean(catalogTarget));
            const catalog =
              catalogTarget &&
              (await this.describeCatalog(
                catalogTarget,
                snapshot.catalog,
                entityId,
              ));
            const enqueued = this.auditQueue.enqueue({
              user: request.user!,
              action,
              module,
              operation,
              entity: snapshot.entity,
              entityId,
              source,
              requestId,
              ipAddress: resolveIp(request),
              userAgent: request.get('user-agent'),
              httpMethod: method,
              route,
              statusCode: response.statusCode,
              success: true,
              durationMs: Date.now() - startedAt,
              before: serializeSnapshot(snapshot.before),
              after: serializeSnapshot(responseBody),
              metadata: toAuditJson({
                requestedChanges: requestBody,
                ...(catalog && { changes: catalog.changes }),
              }),
              details: catalog?.details,
            });
            if (!enqueued) {
              this.logger.error(`No se pudo encolar la auditoría ${requestId}`);
            }
            return responseBody;
          }),
          catchError((error: unknown) => {
            const statusCode =
              error instanceof HttpException ? error.getStatus() : 500;
            const enqueued = this.auditQueue.enqueue({
              user: request.user!,
              action,
              module,
              operation,
              entity: snapshot.entity,
              entityId: snapshot.entityId ?? resolveEntityId(request),
              source,
              requestId,
              ipAddress: resolveIp(request),
              userAgent: request.get('user-agent'),
              httpMethod: method,
              route,
              statusCode,
              success: false,
              durationMs: Date.now() - startedAt,
              before: serializeSnapshot(snapshot.before),
              metadata: toAuditJson({
                requestedChanges: requestBody,
                error:
                  error instanceof Error
                    ? { name: error.name, message: error.message }
                    : String(error),
              }),
              details: snapshot.catalog
                ? catalogFailure(snapshot.catalog, failureReason(error))
                : undefined,
            });
            if (!enqueued) {
              this.logger.error(
                `No se pudo encolar la auditoría fallida ${requestId}`,
              );
            }
            return throwError(() => error);
          }),
        ),
      ),
    );
  }

  /** Compara el catálogo antes y después. Si no puede, queda el registro básico. */
  private async describeCatalog(
    target: CatalogTarget,
    before: CatalogRecord | undefined,
    entityId: string | undefined,
  ): Promise<{ changes: CatalogAuditChange[]; details?: string } | undefined> {
    try {
      const after = target.removes
        ? undefined
        : await this.snapshots.captureCatalog(target, entityId);
      if ((target.id && !before) || (!target.removes && !after)) {
        return undefined;
      }
      const changes = catalogChanges(before, after);
      return {
        changes,
        details: catalogSummary(target, changes, before, after),
      };
    } catch (error: unknown) {
      // El cambio ya se guardó: un fallo aquí no debe convertirlo en error.
      this.logger.error(
        `No se pudo comparar ${target.entity}/${entityId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }
}
