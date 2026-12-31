import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CATEGORY_AUDIT_INCLUDE,
  EXTRA_AUDIT_INCLUDE,
  PRODUCT_AUDIT_INCLUDE,
  type CatalogRecord,
  type CatalogTarget,
} from './catalog-audit';

export interface AuditSnapshot {
  entity: string;
  entityId?: string;
  before?: unknown;
}

function numericId(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : undefined;
}

@Injectable()
export class AuditSnapshotService {
  private readonly logger = new Logger(AuditSnapshotService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Estado completo de un producto, categoría o extra. Nunca interrumpe la operación. */
  async captureCatalog(
    { entity }: CatalogTarget,
    id?: string,
  ): Promise<CatalogRecord | undefined> {
    if (!id) return undefined;
    const where = { id };
    try {
      if (entity === 'product') {
        const row = await this.prisma.product.findUnique({
          where,
          include: PRODUCT_AUDIT_INCLUDE,
        });
        return row ? { entity, row } : undefined;
      }
      if (entity === 'category') {
        const row = await this.prisma.category.findUnique({
          where,
          include: CATEGORY_AUDIT_INCLUDE,
        });
        return row ? { entity, row } : undefined;
      }
      const row = await this.prisma.categoryExtra.findUnique({
        where,
        include: EXTRA_AUDIT_INCLUDE,
      });
      return row ? { entity, row } : undefined;
    } catch (error: unknown) {
      this.logger.warn(
        `No se pudo leer ${entity}/${id} para la auditoría: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  async capture(
    module: string,
    segments: string[],
    params: Record<string, unknown>,
    shouldReadBefore: boolean,
  ): Promise<AuditSnapshot> {
    const id = typeof params.id === 'string' ? params.id : undefined;
    let entity = module;

    if (!shouldReadBefore || !id) return { entity, entityId: id };

    try {
      switch (module) {
        case 'customers':
          entity = 'customer';
          return {
            entity,
            entityId: id,
            before: await this.prisma.customer.findUnique({ where: { id } }),
          };
        case 'users':
          entity = 'user';
          return {
            entity,
            entityId: id,
            before: await this.prisma.user.findUnique({
              where: { id },
              select: {
                id: true,
                username: true,
                email: true,
                firstName: true,
                lastName: true,
                role: true,
                accessRoleId: true,
                isActive: true,
                lockedUntil: true,
                workDays: true,
                createdAt: true,
                updatedAt: true,
              },
            }),
          };
        case 'orders':
          entity = 'order';
          return {
            entity,
            entityId: id,
            before: await this.prisma.order.findUnique({
              where: { id },
              include:
                segments[2] === 'tables'
                  ? { linkedTables: { select: { tableId: true } } }
                  : undefined,
            }),
          };
        case 'config':
          entity = 'app-config';
          return {
            entity,
            entityId: id,
            before: await this.prisma.appConfig.findUnique({ where: { id } }),
          };
        case 'shifts':
          entity = 'shift';
          return {
            entity,
            entityId: id,
            before: await this.prisma.shift.findUnique({ where: { id } }),
          };
        case 'mesas':
          entity = 'mesa';
          return {
            entity,
            entityId: id,
            before: await this.prisma.mesa.findUnique({ where: { id } }),
          };
        case 'kitchens':
          entity = 'kitchen';
          return {
            entity,
            entityId: id,
            before: await this.prisma.kitchen.findUnique({ where: { id } }),
          };
        case 'correlativos':
          entity = 'correlativo';
          return {
            entity,
            entityId: id,
            before: await this.prisma.correlativo.findUnique({ where: { id } }),
          };
        case 'notifications':
          entity = 'notification';
          return {
            entity,
            entityId: id,
            before: await this.prisma.notification.findUnique({
              where: { id },
            }),
          };
        case 'cash-expenses':
          entity = 'cash-expense';
          return {
            entity,
            entityId: id,
            before: await this.prisma.cashExpense.findUnique({ where: { id } }),
          };
        case 'access-control':
          entity = 'access-role';
          return {
            entity,
            entityId: id,
            before: await this.prisma.accessRole.findUnique({ where: { id } }),
          };
        case 'promotions': {
          const promotionId = numericId(id);
          if (promotionId === undefined) return { entity, entityId: id };
          if (segments.includes('happy-hours')) {
            entity = 'happy-hour';
            return {
              entity,
              entityId: id,
              before: await this.prisma.happyHourPromotion.findUnique({
                where: { id: promotionId },
              }),
            };
          }
          if (segments.includes('discounts')) {
            entity = 'discount';
            return {
              entity,
              entityId: id,
              before: await this.prisma.discountPromotion.findUnique({
                where: { id: promotionId },
              }),
            };
          }
          if (segments.includes('coupons')) {
            entity = 'coupon';
            return {
              entity,
              entityId: id,
              before: await this.prisma.cupon.findUnique({
                where: { id: promotionId },
              }),
            };
          }
          if (segments.includes('certificates')) {
            entity = 'certificate';
            return {
              entity,
              entityId: id,
              before: await this.prisma.certificado.findUnique({
                where: { id: promotionId },
              }),
            };
          }
        }
      }
    } catch (error: unknown) {
      this.logger.warn(
        `No se pudo obtener el estado anterior de ${module}/${id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return { entity, entityId: id };
  }
}
