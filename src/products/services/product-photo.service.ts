import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { SyncConfigService } from '../../sync/services/sync-config.service';
import { ProductPhotoRepository } from '../interfaces/product-photo.repository';
import { LocalProductPhotoStore } from './local-product-photo.store';
import { R2ProductPhotoStore } from './r2-product-photo.store';

@Injectable()
export class ProductPhotoService {
  constructor(
    private readonly photos: ProductPhotoRepository,
    private readonly store: LocalProductPhotoStore,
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
    const version = await this.photos.findVersion(productId);
    if (!version) throw new NotFoundException('Foto no disponible');
    try {
      return await this.store.read(version);
    } catch (error) {
      // Puede haberse reemplazado mientras se abría el archivo.
      if (error instanceof NotFoundException) {
        const current = await this.photos.findVersion(productId);
        if (current && current !== version) return this.store.read(current);
      }
      throw error;
    }
  }

  async upload(productId: string, file?: Express.Multer.File) {
    this.assertLocal();
    if (!file?.buffer?.length)
      throw new BadRequestException('Falta el archivo de la foto.');
    const photo = await this.store.save(file);
    let previous: string | null;
    try {
      previous = await this.photos.replace(productId, photo);
    } catch (error) {
      // Ante una confirmación incierta, conservar el archivo si no podemos descartar su uso.
      if (!(await this.photos.isReferenced(photo.version).catch(() => true))) {
        await this.store.discard(photo.version);
      }
      throw error;
    }
    if (previous) await this.store.discard(previous);
    return photo;
  }

  async remove(productId: string) {
    this.assertLocal();
    const previous = await this.photos.replace(productId, null);
    if (previous) await this.store.discard(previous);
  }
}
