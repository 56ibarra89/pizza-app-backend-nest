import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ProductPhotoRepository,
  type PendingPhoto,
  type ProductPhotoFile,
} from '../interfaces/product-photo.repository';

@Injectable()
export class PrismaProductPhotoRepository extends ProductPhotoRepository {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  private ready(now: Date) {
    return {
      nextAttemptAt: { lte: now },
      OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
    };
  }

  pending() {
    return this.prisma.productPhotoSync.findMany({
      where: this.ready(new Date()),
      orderBy: { nextAttemptAt: 'asc' },
      take: 10,
    });
  }

  async claim({ productId, revision }: PendingPhoto) {
    const now = Date.now();
    const result = await this.prisma.productPhotoSync.updateMany({
      where: { productId, revision, ...this.ready(new Date(now)) },
      data: { leaseUntil: new Date(now + 30_000) },
    });
    return result.count === 1;
  }

  async finish({ productId, revision }: PendingPhoto, retryAt?: Date) {
    // Una edición durante la subida pertenece a otra revisión.
    const where = { productId, revision };
    if (retryAt) {
      await this.prisma.productPhotoSync.updateMany({
        where,
        data: {
          attempts: { increment: 1 },
          nextAttemptAt: retryAt,
          leaseUntil: null,
        },
      });
    } else {
      await this.prisma.productPhotoSync.deleteMany({ where });
    }
  }

  async productExists(productId: string) {
    return !!(await this.prisma.product.findFirst({
      where: { id: productId, deletedAt: null, category: { deletedAt: null } },
      select: { id: true },
    }));
  }

  async findData(productId: string) {
    const photo = await this.prisma.productPhoto.findFirst({
      where: {
        productId,
        product: { deletedAt: null, category: { deletedAt: null } },
      },
      select: { data: true },
    });
    return photo?.data ? Buffer.from(photo.data) : null;
  }

  async findDataByVersion(version: string) {
    const photo = await this.prisma.productPhoto.findUnique({
      where: { version },
      select: { data: true },
    });
    return photo?.data ? Buffer.from(photo.data) : null;
  }

  countWithoutData() {
    return this.prisma.productPhoto.count({ where: { data: null } });
  }

  async replace(productId: string, photo: ProductPhotoFile | null) {
    await this.prisma.$transaction(async (tx) => {
      // Bloquear también cuando aún no existe una fila de foto.
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT p.id FROM "Product" p JOIN "Category" c ON c.id = p."categoryId"
        WHERE p.id = ${productId} AND p."deletedAt" IS NULL AND c."deletedAt" IS NULL
        FOR UPDATE OF p
      `;
      if (!rows.length) throw new NotFoundException('Producto no encontrado');
      if (photo) {
        await tx.productPhoto.upsert({
          where: { productId },
          create: { productId, ...photo },
          update: photo,
        });
      } else {
        const removed = await tx.productPhoto.deleteMany({
          where: { productId },
        });
        if (!removed.count) return;
      }
      // La foto, su versión y su publicación se confirman juntas, incluso sin internet.
      const version = photo?.version ?? null;
      await tx.productPhotoSync.upsert({
        where: { productId },
        create: { productId, version },
        update: {
          revision: randomUUID(),
          version,
          attempts: 0,
          nextAttemptAt: new Date(),
        },
      });
    });
  }
}
