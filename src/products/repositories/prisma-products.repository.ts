import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { IProductsRepository } from '../interfaces/products.repository';
import type { CategoryEntity } from '../entities/category.entity';
import type { ProductEntity } from '../entities/product.entity';
import type { CreateCategoryDto } from '../dto/create-category.dto';
import type { UpdateCategoryDto } from '../dto/update-category.dto';
import type { CreateProductDto } from '../dto/create-product.dto';
import type { UpdateProductDto } from '../dto/update-product.dto';
import type {
  CreateCategoryExtraDto,
  UpdateCategoryExtraDto,
} from '../dto/category-extra.dto';
import type { ExtraIngredientEntity } from '../entities/product.entity';
import { validateUpdateProduct } from '../validators/products.validator';
import { SyncOutboxWriterService } from '../../sync/services/sync-outbox-writer.service';

const CATEGORY_EXTRAS_INCLUDE = {
  prices: { orderBy: { size: 'asc' as const } },
};

const PRODUCT_BASE_INCLUDE = {
  photo: { select: { version: true } },
  prices: { orderBy: { size: 'asc' as const } },
  comboGroups: {
    include: {
      options: {
        where: {
          itemProduct: { deletedAt: null, isActive: true },
        },
        include: {
          itemProduct: { select: { id: true, name: true } },
        },
      },
    },
  },
};

const CATEGORY_REVENUE_WINDOW_DAYS = 30;
const CATEGORY_REVENUE_CACHE_TTL_MS = 5 * 60 * 1000;

@Injectable()
export class PrismaProductsRepository implements IProductsRepository {
  private categoryRevenueCache: {
    expiresAt: number;
    revenueByCategory: Map<string, number>;
  } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly syncOutbox?: SyncOutboxWriterService,
  ) {}

  invalidateCategoryRevenueCache(): void {
    this.categoryRevenueCache = null;
  }

  async getCategories(params?: {
    includeMetrics?: boolean;
    includeProductExtras?: boolean;
  }): Promise<CategoryEntity[]> {
    const includeMetrics = params?.includeMetrics !== false;
    const [categories, revenueByCategory] = await Promise.all([
      this.prisma.category.findMany({
        where: { deletedAt: null },
        orderBy: { label: 'asc' },
        include: {
          extras: {
            orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
            include: CATEGORY_EXTRAS_INCLUDE,
          },
          products: {
            where: { deletedAt: null },
            orderBy: { name: 'asc' },
            include: PRODUCT_BASE_INCLUDE,
          },
        },
      }),
      includeMetrics
        ? this.getCategoryRevenueMap()
        : Promise.resolve(new Map<string, number>()),
    ]);

    return categories.map((c) => ({
      id: c.id,
      label: c.label,
      totalRevenue: revenueByCategory.get(c.id) ?? 0,
      icon: c.icon ?? undefined,
      kitchenId: c.kitchenId ?? undefined,
      requiresPreparation: c.requiresPreparation,
      extras: c.extras.map((extra) => this.mapExtra(extra)),
      items: c.products.map((p) =>
        this.mapProduct(
          p,
          params?.includeProductExtras === false ? [] : c.extras,
        ),
      ),
    }));
  }

  private async getCategoryRevenueMap(): Promise<Map<string, number>> {
    const nowMs = Date.now();
    if (
      this.categoryRevenueCache &&
      this.categoryRevenueCache.expiresAt > nowMs
    ) {
      return this.categoryRevenueCache.revenueByCategory;
    }

    const windowStart = new Date(
      nowMs - CATEGORY_REVENUE_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    );
    const categoryRevenue = await this.prisma.$queryRaw<
      Array<{ categoryId: string; totalRevenue: unknown }>
    >`
      WITH "reportableItems" AS (
        SELECT
          p."categoryId",
          oi."orderId",
          oi."price" * GREATEST(oi."quantity" - oi."giftQuantity", 0) AS "grossRevenue",
          COALESCE(o."discountAmount", 0) AS "discountAmount"
        FROM "OrderItem" oi
        INNER JOIN "Order" o ON o.id = oi."orderId"
        INNER JOIN "Product" p ON p.id = oi."productId"
        WHERE o.status = 'PAID'
          AND COALESCE(o."paidAt", o."timestamp") >= ${windowStart}
      ),
      "orderGross" AS (
        SELECT "orderId", SUM("grossRevenue") AS "grossTotal"
        FROM "reportableItems"
        GROUP BY "orderId"
      )
      SELECT
        ri."categoryId",
        SUM(
          GREATEST(
            ri."grossRevenue" - CASE
              WHEN og."grossTotal" > 0
                THEN ri."discountAmount" * ri."grossRevenue" / og."grossTotal"
              ELSE 0
            END,
            0
          )
        ) AS "totalRevenue"
      FROM "reportableItems" ri
      INNER JOIN "orderGross" og ON og."orderId" = ri."orderId"
      GROUP BY ri."categoryId"
    `;

    const revenueByCategory = new Map(
      categoryRevenue.map((row) => [row.categoryId, Number(row.totalRevenue)]),
    );
    this.categoryRevenueCache = {
      expiresAt: nowMs + CATEGORY_REVENUE_CACHE_TTL_MS,
      revenueByCategory,
    };
    return revenueByCategory;
  }

  async createCategory(dto: CreateCategoryDto): Promise<CategoryEntity> {
    const created = this.syncOutbox?.isTransactionalOutboxActive(this.prisma)
      ? await this.prisma.$transaction(async (tx) => {
          const row = await tx.category.create({
            data: {
              label: dto.label,
              icon: dto.icon,
              kitchenId: dto.kitchenId,
              requiresPreparation: dto.requiresPreparation,
            },
            include: { products: true, extras: true },
          });
          await this.syncOutbox?.recordCategoryById(tx, row.id);
          return row;
        })
      : await this.prisma.category.create({
          data: {
            label: dto.label,
            icon: dto.icon,
            kitchenId: dto.kitchenId,
            requiresPreparation: dto.requiresPreparation,
          },
          include: { products: true, extras: true },
        });

    this.invalidateCategoryRevenueCache();
    return {
      id: created.id,
      label: created.label,
      totalRevenue: 0,
      icon: created.icon ?? undefined,
      kitchenId: created.kitchenId ?? undefined,
      requiresPreparation: created.requiresPreparation,
      extras: [],
      items: [],
    };
  }

  async updateCategory(
    id: string,
    dto: UpdateCategoryDto,
  ): Promise<CategoryEntity> {
    if (typeof this.prisma.category?.findFirst === 'function') {
      const existing = await this.prisma.category.findFirst({
        where: { id, deletedAt: null },
        select: { id: true },
      });
      if (!existing) {
        throw new NotFoundException('Categoría no encontrada');
      }
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.category.update({
        where: { id },
        data: {
          label: dto.label,
          icon: dto.icon,
          kitchenId: dto.kitchenId,
          requiresPreparation: dto.requiresPreparation,
        },
        include: {
          extras: {
            orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
            include: CATEGORY_EXTRAS_INCLUDE,
          },
          products: {
            where: { deletedAt: null },
            orderBy: { name: 'asc' },
            include: PRODUCT_BASE_INCLUDE,
          },
        },
      });
      await this.syncOutbox?.recordCategoryById(tx, row.id);
      return row;
    });

    this.invalidateCategoryRevenueCache();
    return {
      id: updated.id,
      label: updated.label,
      totalRevenue: 0,
      icon: updated.icon ?? undefined,
      kitchenId: updated.kitchenId ?? undefined,
      requiresPreparation: updated.requiresPreparation,
      extras: updated.extras.map((extra) => this.mapExtra(extra)),
      items: updated.products.map((p) => this.mapProduct(p, updated.extras)),
    };
  }

  async deleteCategory(id: string): Promise<void> {
    if (typeof this.prisma.category?.findFirst === 'function') {
      const existing = await this.prisma.category.findFirst({
        where: { id, deletedAt: null },
        select: { id: true },
      });
      if (!existing) {
        throw new NotFoundException('Categoría no encontrada');
      }
    }
    const now = new Date();
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      await this.prisma.$transaction(async (tx) => {
        const affectedProducts = await tx.product.findMany({
          where: { categoryId: id, deletedAt: null },
          select: { id: true },
        });
        await tx.product.updateMany({
          where: { categoryId: id, deletedAt: null },
          data: { deletedAt: now },
        });
        await tx.category.update({ where: { id }, data: { deletedAt: now } });
        for (const prod of affectedProducts) {
          await this.syncOutbox?.recordProductById(tx, prod.id);
        }
        await this.syncOutbox?.recordCategoryById(tx, id);
      });
    } else {
      await this.prisma.$transaction([
        this.prisma.product.updateMany({
          where: { categoryId: id, deletedAt: null },
          data: { deletedAt: now },
        }),
        this.prisma.category.update({ where: { id }, data: { deletedAt: now } }),
      ]);
    }
    this.invalidateCategoryRevenueCache();
  }

  async createCategoryExtra(
    categoryId: string,
    dto: CreateCategoryExtraDto,
  ): Promise<ExtraIngredientEntity> {
    this.validateExtraPrices(dto.prices);
    const category = await this.prisma.category.findFirst({
      where: { id: categoryId, deletedAt: null },
      select: { id: true },
    });
    if (!category) throw new NotFoundException('Categoría no encontrada');
    const duplicate = await this.prisma.categoryExtra.findFirst({
      where: {
        categoryId,
        name: { equals: dto.name.trim(), mode: 'insensitive' },
      },
    });
    if (duplicate)
      throw new BadRequestException(
        'Ya existe un extra con ese nombre en la categoría',
      );

    const extra = await this.writeExtra(categoryId, (tx) =>
      tx.categoryExtra.create({
        data: {
          categoryId,
          name: dto.name.trim(),
          isActive: dto.isActive ?? true,
          sortOrder: dto.sortOrder ?? 0,
          prices: {
            create: dto.prices.map((price) => ({
              size: price.size,
              price: price.price,
            })),
          },
        },
        include: CATEGORY_EXTRAS_INCLUDE,
      }),
    );
    return this.mapExtra(extra);
  }

  async updateCategoryExtra(
    categoryId: string,
    extraId: string,
    dto: UpdateCategoryExtraDto,
  ): Promise<ExtraIngredientEntity> {
    const existing = await this.prisma.categoryExtra.findFirst({
      where: { id: extraId, categoryId },
    });
    if (!existing)
      throw new NotFoundException('Extra no encontrado en la categoría');
    if (dto.prices) this.validateExtraPrices(dto.prices);
    if (dto.name) {
      const duplicate = await this.prisma.categoryExtra.findFirst({
        where: {
          categoryId,
          id: { not: extraId },
          name: { equals: dto.name.trim(), mode: 'insensitive' },
        },
      });
      if (duplicate)
        throw new BadRequestException(
          'Ya existe un extra con ese nombre en la categoría',
        );
    }

    const extra = await this.writeExtra(categoryId, async (tx) => {
      if (dto.prices)
        await tx.categoryExtraPrice.deleteMany({ where: { extraId } });
      return tx.categoryExtra.update({
        where: { id: extraId },
        data: {
          name: dto.name?.trim(),
          isActive: dto.isActive,
          sortOrder: dto.sortOrder,
          prices: dto.prices
            ? {
                create: dto.prices.map((price) => ({
                  size: price.size,
                  price: price.price,
                })),
              }
            : undefined,
        },
        include: CATEGORY_EXTRAS_INCLUDE,
      });
    });
    return this.mapExtra(extra);
  }

  async deleteCategoryExtra(
    categoryId: string,
    extraId: string,
  ): Promise<void> {
    await this.writeExtra(categoryId, async (tx) => {
      const deleted = await tx.categoryExtra.deleteMany({
        where: { id: extraId, categoryId },
      });
      if (!deleted.count)
        throw new NotFoundException('Extra no encontrado en la categoría');
    });
  }

  private writeExtra<T>(
    categoryId: string,
    write: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      if (!this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
        return write(tx);
      }
      // Los extras viajan juntos. Serializar por categoría evita perder ediciones simultáneas.
      await tx.category.update({
        where: { id: categoryId, deletedAt: null },
        data: { updatedAt: new Date() },
      });
      const result = await write(tx);
      await this.syncOutbox.recordCategoryById(tx, categoryId);
      return result;
    });
  }

  async getProducts(params?: {
    categoryId?: string;
  }): Promise<ProductEntity[]> {
    const products = await this.prisma.product.findMany({
      where: {
        deletedAt: null,
        category: { deletedAt: null },
        ...(params?.categoryId ? { categoryId: params.categoryId } : {}),
      },
      orderBy: { name: 'asc' },
      include: {
        ...PRODUCT_BASE_INCLUDE,
        category: {
          include: {
            extras: {
              where: { isActive: true },
              orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
              include: CATEGORY_EXTRAS_INCLUDE,
            },
          },
        },
      },
    });

    return products.map((p) => this.mapProduct(p));
  }

  async getProductById(id: string): Promise<ProductEntity | null> {
    const product = await this.prisma.product.findFirst({
      where: { id, deletedAt: null, category: { deletedAt: null } },
      include: {
        ...PRODUCT_BASE_INCLUDE,
        category: {
          include: {
            extras: {
              where: { isActive: true },
              orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
              include: CATEGORY_EXTRAS_INCLUDE,
            },
          },
        },
      },
    });
    return product ? this.mapProduct(product) : null;
  }

  async createProduct(dto: CreateProductDto): Promise<ProductEntity> {
    await this.assertValidProductReferences(dto.categoryId, dto.comboGroups);
    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.product.create({
        data: {
          categoryId: dto.categoryId,
          name: dto.name,
          description: dto.description,
          isActive: dto.isActive ?? true,
          hasMultipleSizes: dto.hasMultipleSizes ?? false,
          isCombo: dto.isCombo ?? false,
          prices: {
            create: dto.prices.map((p) => ({ size: p.size, price: p.price })),
          },
          comboGroups: dto.comboGroups?.length
            ? {
                create: dto.comboGroups.map((g) => ({
                  name: g.name,
                  requiredCount: g.requiredCount,
                  options: {
                    create: g.options.map((o) => ({
                      itemProductId: o.itemProductId,
                      size: o.size || null,
                      extraPrice: o.extraPrice ?? 0,
                    })),
                  },
                })),
              }
            : undefined,
        },
        include: {
          ...PRODUCT_BASE_INCLUDE,
          category: {
            include: {
              extras: {
                where: { isActive: true },
                orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
                include: CATEGORY_EXTRAS_INCLUDE,
              },
            },
          },
        },
      });
      await this.syncOutbox?.recordProductById(tx, row.id);
      return row;
    });

    this.invalidateCategoryRevenueCache();
    return this.mapProduct(created);
  }

  async updateProduct(
    id: string,
    dto: UpdateProductDto,
  ): Promise<ProductEntity> {
    await this.assertValidProductReferences(
      dto.categoryId,
      dto.comboGroups,
      id,
    );
    const updated = await this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Product"
        WHERE id = ${id} AND "deletedAt" IS NULL
          AND EXISTS (SELECT 1 FROM "Category" WHERE id = "Product"."categoryId" AND "deletedAt" IS NULL)
        FOR UPDATE
      `;
      if (!locked) throw new NotFoundException('Producto no encontrado');

      const current = await tx.product.findUniqueOrThrow({
        where: { id },
        include: { prices: { orderBy: { size: 'asc' } } },
      });
      const currentProduct = this.mapProduct(current);
      validateUpdateProduct(
        dto,
        dto.hasMultipleSizes ?? current.hasMultipleSizes,
        currentProduct,
      );

      const legacyComboPrices =
        current.isCombo && current.comboPrice !== null
          ? currentProduct.prices
          : undefined;
      const prices = dto.prices ?? legacyComboPrices;
      if (prices && current.prices.length) {
        await tx.productPrice.deleteMany({ where: { productId: id } });
      }
      if (dto.comboGroups || dto.isCombo === false) {
        await tx.comboGroup.deleteMany({ where: { productId: id } });
      }
      const row = await tx.product.update({
        where: { id },
        data: {
          categoryId: dto.categoryId,
          name: dto.name,
          description: dto.description,
          isActive: dto.isActive,
          hasMultipleSizes: dto.hasMultipleSizes,
          isCombo: dto.isCombo,
          comboPrice: current.comboPrice !== null ? null : undefined,
          prices: prices
            ? {
                create: prices.map((p) => ({
                  size: p.size,
                  price: p.price,
                })),
              }
            : undefined,
          comboGroups: dto.comboGroups
            ? dto.comboGroups.length
              ? {
                  create: dto.comboGroups.map((g) => ({
                    name: g.name,
                    requiredCount: g.requiredCount,
                    options: {
                      create: g.options.map((o) => ({
                        itemProductId: o.itemProductId,
                        size: o.size || null,
                        extraPrice: o.extraPrice ?? 0,
                      })),
                    },
                  })),
                }
              : undefined
            : undefined,
        },
        include: {
          ...PRODUCT_BASE_INCLUDE,
          category: {
            include: {
              extras: {
                where: { isActive: true },
                orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
                include: CATEGORY_EXTRAS_INCLUDE,
              },
            },
          },
        },
      });
      await this.syncOutbox?.recordProductById(tx, row.id);
      return row;
    });

    this.invalidateCategoryRevenueCache();
    return this.mapProduct(updated);
  }

  async deleteProduct(id: string): Promise<void> {
    if (typeof this.prisma.product?.findFirst === 'function') {
      const existing = await this.prisma.product.findFirst({
        where: { id, deletedAt: null },
        select: { id: true },
      });
      if (!existing) {
        throw new NotFoundException('Producto no encontrado');
      }
    }
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      await this.prisma.$transaction(async (tx) => {
        await tx.product.update({
          where: { id },
          data: { deletedAt: new Date() },
        });
        await this.syncOutbox?.recordProductById(tx, id);
      });
    } else {
      await this.prisma.product.update({
        where: { id },
        data: { deletedAt: new Date() },
      });
    }
    this.invalidateCategoryRevenueCache();
  }

  private async assertValidProductReferences(
    categoryId: string | undefined,
    comboGroups: CreateProductDto['comboGroups'],
    productIdToExclude?: string,
  ): Promise<void> {
    if (categoryId && typeof this.prisma.category?.findFirst === 'function') {
      const category = await this.prisma.category.findFirst({
        where: { id: categoryId, deletedAt: null },
        select: { id: true },
      });
      if (!category) {
        throw new BadRequestException('La categoría especificada no existe.');
      }
    }

    const optionProductIds = [
      ...new Set(
        (comboGroups ?? [])
          .flatMap((group) => group.options.map((opt) => opt.itemProductId))
          .filter(Boolean),
      ),
    ];
    if (optionProductIds.length === 0) return;

    if (productIdToExclude && optionProductIds.includes(productIdToExclude)) {
      throw new BadRequestException(
        'Un combo no puede incluirse a sí mismo como opción.',
      );
    }

    if (typeof this.prisma.product?.findMany === 'function') {
      const foundProducts = await this.prisma.product.findMany({
        where: { id: { in: optionProductIds }, deletedAt: null },
        select: { id: true },
      });
      if (foundProducts.length !== optionProductIds.length) {
        throw new BadRequestException(
          'Uno o más productos referenciados en las opciones del combo no existen.',
        );
      }
    }
  }

  private mapExtra(extra: {
    id: string;
    name: string;
    isActive: boolean;
    sortOrder: number;
    prices: { size: string; price: unknown }[];
  }): ExtraIngredientEntity {
    return {
      id: extra.id,
      name: extra.name,
      isActive: extra.isActive,
      sortOrder: extra.sortOrder,
      prices: extra.prices.map((price) => ({
        size: price.size,
        price: Number(price.price),
      })),
    };
  }

  private validateExtraPrices(prices: Array<{ size: string }>): void {
    const sizes = prices.map((price) => price.size.trim().toLowerCase());
    if (new Set(sizes).size !== sizes.length) {
      throw new BadRequestException('El extra contiene tamaños duplicados');
    }
  }

  private mapProduct(
    p: {
      id: string;
      categoryId: string;
      name: string;
      description: string | null;
      photo?: { version: string } | null;
      isActive: boolean;
      hasMultipleSizes: boolean;
      isCombo?: boolean;
      comboPrice?: unknown;
      prices: { size: string; price: unknown }[];
      category?: {
        kitchenId?: string | null;
        requiresPreparation?: boolean;
        extras: Array<{
          id: string;
          name: string;
          isActive: boolean;
          sortOrder: number;
          prices: { size: string; price: unknown }[];
        }>;
      };
      comboGroups?: Array<{
        id: string;
        name: string;
        requiredCount: number;
        options: Array<{
          id: string;
          itemProductId: string;
          size: string | null;
          extraPrice: unknown;
          itemProduct?: { id: string; name: string } | null;
        }>;
      }>;
    },
    categoryExtras?: Array<{
      id: string;
      name: string;
      isActive: boolean;
      sortOrder: number;
      prices: { size: string; price: unknown }[];
    }>,
  ): ProductEntity {
    const storedPrices = p.prices.map((price) => ({
      size: price.size,
      price: Number(price.price),
    }));
    // Las filas antiguas mantienen el importe que usaban para cobrar hasta su próxima edición.
    const comboPrice = p.isCombo
      ? p.comboPrice == null
        ? storedPrices[0]?.price
        : Number(p.comboPrice)
      : undefined;
    const prices =
      comboPrice === undefined
        ? storedPrices
        : [{ size: storedPrices[0]?.size ?? 'único', price: comboPrice }];

    const inheritedExtras = categoryExtras ?? p.category?.extras ?? [];
    let extras: ExtraIngredientEntity[] | undefined;
    if (inheritedExtras.length) {
      const productSizes = new Set(
        prices.map((price) => price.size.toLowerCase()),
      );
      extras = inheritedExtras
        .filter((extra) => extra.isActive)
        .map((row) => {
          const extra = this.mapExtra(row);
          return {
            ...extra,
            prices: extra.prices.filter((price) =>
              productSizes.has(price.size.toLowerCase()),
            ),
          };
        })
        .filter((extra) => extra.prices.length > 0);
    }

    const comboGroups = p.comboGroups?.length
      ? p.comboGroups.map((g) => ({
          id: g.id,
          name: g.name,
          requiredCount: g.requiredCount,
          options: g.options.map((o) => ({
            id: o.id,
            itemProductId: o.itemProductId,
            itemProductName: o.itemProduct?.name,
            size: o.size ?? undefined,
            extraPrice: Number(o.extraPrice || 0),
          })),
        }))
      : undefined;

    return {
      id: p.id,
      categoryId: p.categoryId,
      kitchenId: p.category?.kitchenId ?? undefined,
      requiresPreparation: p.category?.requiresPreparation,
      name: p.name,
      description: p.description ?? undefined,
      ...(p.photo && { photoVersion: p.photo.version }),
      isActive: p.isActive,
      hasMultipleSizes: p.hasMultipleSizes,
      isCombo: p.isCombo ?? false,
      comboPrice,
      prices,
      extras,
      comboGroups,
    };
  }
}
