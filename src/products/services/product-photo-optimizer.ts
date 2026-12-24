import { BadRequestException, Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { ProductPhotoFile } from '../interfaces/product-photo.repository';

const INVALID_PHOTO =
  'Selecciona una foto JPEG, PNG o WebP válida, sin animación y de hasta 25 megapíxeles.';

@Injectable()
export class ProductPhotoOptimizer {
  async optimize(file: Express.Multer.File): Promise<ProductPhotoFile> {
    const input = file.buffer;
    const validHeader =
      (file.mimetype === 'image/jpeg' &&
        input.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) ||
      (file.mimetype === 'image/png' &&
        input.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) ||
      (file.mimetype === 'image/webp' &&
        input.toString('latin1', 0, 4) === 'RIFF' &&
        input.toString('latin1', 8, 12) === 'WEBP');
    if (!validHeader) throw new BadRequestException(INVALID_PHOTO);

    try {
      const image = sharp(input, {
        limitInputPixels: 25_000_000,
        failOn: 'warning',
      });
      const metadata = await image.metadata();
      if ((metadata.pages ?? 1) > 1) throw new Error('Imagen animada');
      const { data, info } = await image
        .autoOrient()
        .resize(800, 600, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer({ resolveWithObject: true });
      return {
        version: randomUUID(),
        byteSize: data.length,
        width: info.width,
        height: info.height,
        sha256: createHash('sha256').update(data).digest('hex'),
        data: new Uint8Array(data),
      };
    } catch {
      throw new BadRequestException(INVALID_PHOTO);
    }
  }
}
