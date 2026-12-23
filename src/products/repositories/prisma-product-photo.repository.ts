import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ProductPhotoRepository,
  type ProductPhoto,
} from '../interfaces/product-photo.repository';

@Injectable()
export class PrismaProductPhotoRepository extends ProductPhotoRepository {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async findVersion(productId: string) {
    const photo = await this.prisma.productPhoto.findFirst({
      where: {
        productId,
        product: { deletedAt: null, category: { deletedAt: null } },
      },
      select: { version: true },
    });
    return photo?.version ?? null;
  }

  async isReferenced(version: string) {
    return !!(await this.prisma.productPhoto.findUnique({
      where: { version },
      select: { productId: true },
    }));
  }

  replace(productId: string, photo: ProductPhoto | null) {
    return this.prisma.$transaction(async (tx) => {
      // Bloquear también cuando aún no existe una fila de foto.
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT p.id FROM "Product" p JOIN "Category" c ON c.id = p."categoryId"
        WHERE p.id = ${productId} AND p."deletedAt" IS NULL AND c."deletedAt" IS NULL
        FOR UPDATE OF p
      `;
      if (!rows.length) throw new NotFoundException('Producto no encontrado');
      const previous = await tx.productPhoto.findUnique({
        where: { productId },
        select: { version: true },
      });
      if (photo) {
        await tx.productPhoto.upsert({
          where: { productId },
          create: { productId, ...photo },
          update: photo,
        });
      } else if (previous) {
        await tx.productPhoto.delete({ where: { productId } });
      }
      return previous?.version ?? null;
    });
  }
}
