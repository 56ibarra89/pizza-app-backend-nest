import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import type { ProductPhoto } from '../interfaces/product-photo.repository';

const INVALID_PHOTO =
  'Selecciona una foto JPEG, PNG o WebP válida, sin animación y de hasta 25 megapíxeles.';

@Injectable()
export class LocalProductPhotoStore {
  private readonly logger = new Logger(LocalProductPhotoStore.name);
  private readonly directory: string;

  constructor(config: ConfigService) {
    this.directory = resolve(
      config.get<string>('PRODUCT_PHOTO_DIR')?.trim() ||
        'storage/product-photos',
    );
  }

  private filename(version: string) {
    // La versión es un UUID generado por la API y validado por PostgreSQL.
    return join(this.directory, version + '.webp');
  }

  private async optimize(file: Express.Multer.File) {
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
      return await image
        .autoOrient()
        .resize(800, 600, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer({ resolveWithObject: true });
    } catch {
      throw new BadRequestException(INVALID_PHOTO);
    }
  }

  async save(file: Express.Multer.File): Promise<ProductPhoto> {
    const { data, info } = await this.optimize(file);
    const version = randomUUID();
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await writeFile(this.filename(version), data, {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        await this.discard(version);
      throw new ServiceUnavailableException(
        'No se pudo guardar la foto en el servidor local.',
      );
    }
    return {
      version,
      byteSize: data.length,
      width: info.width,
      height: info.height,
    };
  }

  async read(version: string) {
    try {
      return await readFile(this.filename(version));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new NotFoundException('Foto no disponible');
      }
      throw new ServiceUnavailableException(
        'No se pudo leer la foto en el servidor local.',
      );
    }
  }

  async discard(version: string) {
    try {
      await unlink(this.filename(version));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn(
          `No se pudo retirar la foto local sin referencia ${version}`,
        );
      }
    }
  }
}
