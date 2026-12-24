import { Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { R2ProductPhotoStore } from './r2-product-photo.store';
import type { IProductsRepository } from '../interfaces/products.repository';
import { PRODUCTS_REPOSITORY } from '../interfaces/products.repository';
import type { CreateCategoryDto } from '../dto/create-category.dto';
import type { UpdateCategoryDto } from '../dto/update-category.dto';
import type { CreateProductDto } from '../dto/create-product.dto';
import type { UpdateProductDto } from '../dto/update-product.dto';
import type { CategoryEntity } from '../entities/category.entity';
import type {
  ExtraIngredientEntity,
  ProductEntity,
} from '../entities/product.entity';
import type {
  CreateCategoryExtraDto,
  UpdateCategoryExtraDto,
} from '../dto/category-extra.dto';
import { validateCreateProduct } from '../validators/products.validator';

@Injectable()
export class ProductsService {
  constructor(
    @Inject(PRODUCTS_REPOSITORY) private readonly repo: IProductsRepository,
    @Optional() private readonly photos?: R2ProductPhotoStore,
  ) {}

  async getCategories(params?: {
    includeMetrics?: boolean;
    includeProductExtras?: boolean;
  }): Promise<CategoryEntity[]> {
    const categories = await this.repo.getCategories(params);
    if (this.photos?.reader) {
      await this.photos.applyVersions(categories.flatMap((c) => c.items));
    }
    return categories;
  }

  createCategory(dto: CreateCategoryDto): Promise<CategoryEntity> {
    return this.repo.createCategory(dto);
  }

  updateCategory(id: string, dto: UpdateCategoryDto): Promise<CategoryEntity> {
    return this.repo.updateCategory(id, dto);
  }

  deleteCategory(id: string): Promise<void> {
    return this.repo.deleteCategory(id);
  }

  createCategoryExtra(
    categoryId: string,
    dto: CreateCategoryExtraDto,
  ): Promise<ExtraIngredientEntity> {
    return this.repo.createCategoryExtra(categoryId, dto);
  }

  updateCategoryExtra(
    categoryId: string,
    extraId: string,
    dto: UpdateCategoryExtraDto,
  ): Promise<ExtraIngredientEntity> {
    return this.repo.updateCategoryExtra(categoryId, extraId, dto);
  }

  deleteCategoryExtra(categoryId: string, extraId: string): Promise<void> {
    return this.repo.deleteCategoryExtra(categoryId, extraId);
  }

  async getProducts(params?: { categoryId?: string }): Promise<ProductEntity[]> {
    const products = await this.repo.getProducts(params);
    await this.photos?.applyVersions(products);
    return products;
  }

  async getProductById(id: string): Promise<ProductEntity> {
    const found = await this.repo.getProductById(id);
    if (!found) throw new NotFoundException('Producto no encontrado');
    await this.photos?.applyVersions([found]);
    return found;
  }

  createProduct(dto: CreateProductDto): Promise<ProductEntity> {
    validateCreateProduct(dto);
    return this.repo.createProduct(dto);
  }

  updateProduct(id: string, dto: UpdateProductDto): Promise<ProductEntity> {
    return this.repo.updateProduct(id, dto);
  }

  deleteProduct(id: string): Promise<void> {
    return this.repo.deleteProduct(id);
  }
}
