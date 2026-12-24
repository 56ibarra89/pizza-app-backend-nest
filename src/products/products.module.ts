import { Module } from '@nestjs/common';
import { ProductsController } from './controllers/products.controller';
import { ProductPhotoController } from './controllers/product-photo.controller';
import { ProductPhotoRepository } from './interfaces/product-photo.repository';
import { PrismaProductPhotoRepository } from './repositories/prisma-product-photo.repository';
import { ProductPhotoOptimizer } from './services/product-photo-optimizer';
import { R2ProductPhotoStore } from './services/r2-product-photo.store';
import { ProductPhotoSyncService } from './services/product-photo-sync.service';
import { ProductPhotoService } from './services/product-photo.service';
import { ProductsService } from './services/products.service';
import { PRODUCTS_REPOSITORY } from './interfaces/products.repository';
import { PrismaProductsRepository } from './repositories/prisma-products.repository';

@Module({
  controllers: [ProductsController, ProductPhotoController],
  providers: [
    ProductsService,
    ProductPhotoService,
    ProductPhotoOptimizer,
    R2ProductPhotoStore,
    ProductPhotoSyncService,
    { provide: ProductPhotoRepository, useClass: PrismaProductPhotoRepository },
    {
      provide: PRODUCTS_REPOSITORY,
      useClass: PrismaProductsRepository,
    },
  ],
  exports: [ProductsService, ProductPhotoRepository],
})
export class ProductsModule {}
