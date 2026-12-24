import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { SyncConfigService } from '../../sync/services/sync-config.service';
import {
  ProductPhotoRepository,
  type ProductPhoto,
} from '../interfaces/product-photo.repository';
import { ProductPhotoOptimizer } from './product-photo-optimizer';
import { R2ProductPhotoStore } from './r2-product-photo.store';

@Injectable()
export class ProductPhotoService {
  constructor(
    private readonly photos: ProductPhotoRepository,
    private readonly optimizer: ProductPhotoOptimizer,
    private readonly sync: SyncConfigService,
    private readonly remote: R2ProductPhotoStore,
  ) {}

  private assertLocal() {
    if (
      process.env.DYNO ||
      this.remote.reader ||
      this.sync.getRole() === 'receiver' ||
      this.sync.getOperationalMode() !== 'local'
    ) {
      throw new ForbiddenException(
        'Administra las fotos desde el servidor local.',
      );
    }
  }

  async read(productId: string) {
    if (this.remote.reader) {
      if (!(await this.photos.productExists(productId))) {
        throw new NotFoundException('Foto no disponible');
      }
      return this.remote.read(productId);
    }
    this.assertLocal();
    const data = await this.photos.findData(productId);
    if (!data) throw new NotFoundException('Foto no disponible');
    return data;
  }

  async upload(
    productId: string,
    file?: Express.Multer.File,
  ): Promise<ProductPhoto> {
    this.assertLocal();
    if (!file?.buffer?.length)
      throw new BadRequestException('Falta el archivo de la foto.');
    const photo = await this.optimizer.optimize(file);
    await this.photos.replace(productId, photo);
    const { version, byteSize, width, height } = photo;
    return { version, byteSize, width, height };
  }

  async remove(productId: string) {
    this.assertLocal();
    await this.photos.replace(productId, null);
  }
}
