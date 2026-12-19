import { Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SyncOutboxWriterService } from '../../sync/services/sync-outbox-writer.service';
import type {
  CreateHappyHourPromotionData,
  HappyHourWithRelations,
  IHappyHourPromotionsRepository,
  UpdateHappyHourPromotionData,
} from '../interfaces/happy-hour-promotions.repository';

@Injectable()
export class PrismaHappyHourPromotionsRepository implements IHappyHourPromotionsRepository {
  private readonly includeRelations = {
    products: true,
    categories: true,
  } as const;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly syncOutbox?: SyncOutboxWriterService,
  ) {}

  list(): Promise<HappyHourWithRelations[]> {
    return this.prisma.happyHourPromotion.findMany({
      where: { deletedAt: null },
      orderBy: { id: 'asc' },
      include: this.includeRelations,
    });
  }

  findById(id: number): Promise<HappyHourWithRelations | null> {
    return this.prisma.happyHourPromotion.findFirst({
      where: { id, deletedAt: null },
      include: this.includeRelations,
    });
  }

  async create(data: CreateHappyHourPromotionData): Promise<HappyHourWithRelations> {
    const { productIds, categoryIds, ...fields } = data;

    const created = await this.prisma.happyHourPromotion.create({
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
        await this.syncOutbox?.recordHappyHourPromotionById(tx, created.id);
      });
    }
    return created;
  }

  async update(
    id: number,
    data: UpdateHappyHourPromotionData,
  ): Promise<HappyHourWithRelations> {
    const { productIds, categoryIds, ...fields } = data;

    const updated = await this.prisma.happyHourPromotion.update({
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
        await this.syncOutbox?.recordHappyHourPromotionById(tx, updated.id);
      });
    }
    return updated;
  }

  async delete(id: number): Promise<void> {
    await this.prisma.happyHourPromotion.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      await this.prisma.$transaction(async (tx) => {
        await this.syncOutbox?.recordHappyHourPromotionById(tx, id);
      });
    }
  }
}
