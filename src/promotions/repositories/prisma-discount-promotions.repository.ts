import { Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SyncOutboxWriterService } from '../../sync/services/sync-outbox-writer.service';
import type {
  CreateDiscountPromotionData,
  DiscountWithRelations,
  IDiscountPromotionsRepository,
  UpdateDiscountPromotionData,
} from '../interfaces/discount-promotions.repository';

@Injectable()
export class PrismaDiscountPromotionsRepository implements IDiscountPromotionsRepository {
  private readonly includeRelations = {
    products: true,
    categories: true,
  } as const;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly syncOutbox?: SyncOutboxWriterService,
  ) {}

  list(): Promise<DiscountWithRelations[]> {
    return this.prisma.discountPromotion.findMany({
      where: { deletedAt: null },
      orderBy: { id: 'asc' },
      include: this.includeRelations,
    });
  }

  findById(id: number): Promise<DiscountWithRelations | null> {
    return this.prisma.discountPromotion.findFirst({
      where: { id, deletedAt: null },
      include: this.includeRelations,
    });
  }

  async create(data: CreateDiscountPromotionData): Promise<DiscountWithRelations> {
    const { productIds, categoryIds, ...fields } = data;

    const created = await this.prisma.discountPromotion.create({
      data: {
        ...fields,
        ...(productIds?.length
          ? {
              products: {
                create: productIds.map((productId) => ({ productId })),
              },
            }
          : {}),
        ...(categoryIds?.length
          ? {
              categories: {
                create: categoryIds.map((categoryId) => ({ categoryId })),
              },
            }
          : {}),
      },
      include: this.includeRelations,
    });
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      await this.prisma.$transaction(async (tx) => {
        await this.syncOutbox?.recordDiscountPromotionById(tx, created.id);
      });
    }
    return created;
  }

  async update(
    id: number,
    data: UpdateDiscountPromotionData,
  ): Promise<DiscountWithRelations> {
    const { productIds, categoryIds, ...fields } = data;

    const updated = await this.prisma.discountPromotion.update({
      where: { id },
      data: {
        ...fields,
        ...(productIds !== undefined
          ? {
              products: {
                deleteMany: {},
                create: productIds.map((productId) => ({ productId })),
              },
            }
          : {}),
        ...(categoryIds !== undefined
          ? {
              categories: {
                deleteMany: {},
                create: categoryIds.map((categoryId) => ({ categoryId })),
              },
            }
          : {}),
      },
      include: this.includeRelations,
    });
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      await this.prisma.$transaction(async (tx) => {
        await this.syncOutbox?.recordDiscountPromotionById(tx, updated.id);
      });
    }
    return updated;
  }

  async delete(id: number): Promise<void> {
    await this.prisma.discountPromotion.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      await this.prisma.$transaction(async (tx) => {
        await this.syncOutbox?.recordDiscountPromotionById(tx, id);
      });
    }
  }
}
