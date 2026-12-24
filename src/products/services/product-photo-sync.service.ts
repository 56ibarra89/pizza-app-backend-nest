import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { WriteAuthorityService } from '../../sync/services/write-authority.service';
import { ProductPhotoRepository } from '../interfaces/product-photo.repository';
import { R2ProductPhotoStore } from './r2-product-photo.store';

@Injectable()
export class ProductPhotoSyncService {
  private readonly logger = new Logger(ProductPhotoSyncService.name);
  private running = false;

  constructor(
    private readonly photos: ProductPhotoRepository,
    private readonly remote: R2ProductPhotoStore,
    private readonly authority: WriteAuthorityService,
  ) {}

  private canPublish() {
    const state = this.authority.getSnapshot();
    return (
      state.nodeRole === 'sender' &&
      state.operationalMode === 'local' &&
      state.writeEnabled &&
      !state.isDraining &&
      !state.diskFenceActive
    );
  }

  @Cron('*/15 * * * * *')
  async flush() {
    if (!this.remote.publisher || this.running || !this.canPublish()) return;
    this.running = true;
    try {
      for (const job of await this.photos.pending()) {
        if (!this.canPublish()) break;
        if (!(await this.photos.claim(job))) continue;
        try {
          const bytes = job.version
            ? await this.photos.findDataByVersion(job.version)
            : null;
          // Una foto ausente se reintenta. Solo una versión nula retira la copia.
          if (job.version && !bytes) throw new Error('Foto no disponible');
          await this.remote.publish(job.productId, bytes);
          await this.photos.finish(job);
        } catch {
          const delay = Math.min(
            900_000,
            15_000 * 2 ** Math.min(job.attempts, 6),
          );
          await this.photos.finish(job, new Date(Date.now() + delay));
          this.logger.warn(
            'Publicación de foto pendiente de reintento: ' + job.productId,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }
}
