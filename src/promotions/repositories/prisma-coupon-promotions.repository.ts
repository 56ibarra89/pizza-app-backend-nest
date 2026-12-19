import { Injectable, Optional } from '@nestjs/common';
import type { Cupon } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SyncOutboxWriterService } from '../../sync/services/sync-outbox-writer.service';
import type {
  CreateCouponPromotionData,
  ICouponPromotionsRepository,
  UpdateCouponPromotionData,
} from '../interfaces/coupon-promotions.repository';

@Injectable()
export class PrismaCouponPromotionsRepository implements ICouponPromotionsRepository {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly syncOutbox?: SyncOutboxWriterService,
  ) {}

  list(): Promise<Cupon[]> {
    return this.prisma.cupon.findMany({
      where: { deletedAt: null },
      orderBy: { id: 'asc' },
    });
  }

  findById(id: number): Promise<Cupon | null> {
    return this.prisma.cupon.findFirst({
      where: { id, deletedAt: null },
    });
  }

  findByCode(code: string): Promise<Cupon | null> {
    return this.prisma.cupon.findFirst({
      where: { code, deletedAt: null },
    });
  }

  async create(data: CreateCouponPromotionData): Promise<Cupon> {
    if (typeof this.prisma.cupon?.findFirst === 'function') {
      const softDeleted = await this.prisma.cupon.findFirst({
        where: { code: data.code, deletedAt: { not: null } },
      });
      if (softDeleted) {
        await this.prisma.cupon.update({
          where: { id: softDeleted.id },
          data: {
            code: `${softDeleted.code}__DEL_${softDeleted.id}_${Date.now()}`,
          },
        });
      }
    }
    const created = await this.prisma.cupon.create({ data });
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      await this.prisma.$transaction(async (tx) => {
        await this.syncOutbox?.recordCouponById(tx, created.id);
      });
    }
    return created;
  }

  async update(id: number, data: UpdateCouponPromotionData): Promise<Cupon> {
    if (data.code && typeof this.prisma.cupon?.findFirst === 'function') {
      const softDeleted = await this.prisma.cupon.findFirst({
        where: {
          code: data.code,
          id: { not: id },
          deletedAt: { not: null },
        },
      });
      if (softDeleted) {
        await this.prisma.cupon.update({
          where: { id: softDeleted.id },
          data: {
            code: `${softDeleted.code}__DEL_${softDeleted.id}_${Date.now()}`,
          },
        });
      }
    }
    const updated = await this.prisma.cupon.update({ where: { id }, data });
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      await this.prisma.$transaction(async (tx) => {
        await this.syncOutbox?.recordCouponById(tx, updated.id);
      });
    }
    return updated;
  }

  async delete(id: number): Promise<void> {
    await this.prisma.cupon.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      await this.prisma.$transaction(async (tx) => {
        await this.syncOutbox?.recordCouponById(tx, id);
      });
    }
  }
}
