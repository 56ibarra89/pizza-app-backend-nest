import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { isUUID } from 'class-validator';
import type { ProductEntity } from '../entities/product.entity';
import { photoCredentials } from './r2-photo-credentials';

const PREFIX = 'product-photos/v1/';
const MAX_BYTES = 10 * 1024 * 1024;

@Injectable()
export class R2ProductPhotoStore implements OnModuleDestroy {
  private readonly logger = new Logger(R2ProductPhotoStore.name);
  private readonly client?: S3Client;
  private readonly bucket: string = '';
  readonly reader: boolean;
  readonly publisher: boolean;
  private versions = new Map<string, string>();
  private expires = 0;
  private refreshing?: Promise<void>;

  constructor(config: ConfigService) {
    const mode = config.get<string>('R2_PHOTO_MODE')?.trim();
    this.reader = mode === 'reader';
    this.publisher = mode === 'publisher' && !process.env.DYNO;
    if (!mode || mode === 'off') return;
    const credentials = photoCredentials(config);
    this.bucket = credentials.R2_BUCKET_NAME ?? '';
    const account = credentials.R2_ACCOUNT_ID ?? '';
    const accessKeyId = credentials.R2_ACCESS_KEY_ID;
    const secretAccessKey = credentials.R2_SECRET_ACCESS_KEY;
    if (
      (!this.publisher && !this.reader) ||
      !/^[a-f0-9]{32}$/i.test(account) ||
      !this.bucket ||
      !accessKeyId ||
      !secretAccessKey
    ) {
      this.publisher = false;
      this.logger.warn(
        'Configuración de fotos R2 incompleta o modo no permitido.',
      );
      return;
    }
    this.client = new S3Client({
      region: 'auto',
      endpoint: 'https://' + account + '.r2.cloudflarestorage.com',
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      maxAttempts: 1,
    });
  }

  onModuleDestroy() {
    this.client?.destroy();
  }

  private object(id: string) {
    if (!isUUID(id)) throw new NotFoundException('Foto no disponible');
    return { Bucket: this.bucket, Key: PREFIX + id + '.webp' };
  }

  async publish(id: string, bytes: Buffer | null) {
    if (!this.publisher || !this.client)
      throw new ServiceUnavailableException();
    const object = this.object(id);
    const options = { abortSignal: AbortSignal.timeout(10_000) };
    if (bytes) {
      await this.client.send(
        new PutObjectCommand({
          ...object,
          Body: bytes,
          ContentType: 'image/webp',
        }),
        options,
      );
    } else {
      await this.client.send(new DeleteObjectCommand(object), options);
    }
  }

  async read(id: string) {
    if (!this.reader || !this.client) throw new ServiceUnavailableException();
    try {
      const result = await this.client.send(
        new GetObjectCommand(this.object(id)),
        {
          abortSignal: AbortSignal.timeout(8_000),
        },
      );
      if (
        !result.Body ||
        !result.ContentLength ||
        result.ContentLength > MAX_BYTES ||
        result.ContentType !== 'image/webp'
      ) {
        if (result.Body && 'destroy' in result.Body) result.Body.destroy();
        throw new Error('Objeto no válido');
      }
      return Buffer.from(await result.Body.transformToByteArray());
    } catch (error) {
      if (error instanceof Error && error.name === 'NoSuchKey') {
        this.expires = 0;
        throw new NotFoundException('Foto no disponible');
      }
      throw new ServiceUnavailableException(
        'No se pudo leer la foto en la nube.',
      );
    }
  }

  // Un listado compartido por catálogo evita una consulta R2 por producto.
  private async refresh() {
    if (!this.client) return;
    const next = new Map<string, string>();
    const abortSignal = AbortSignal.timeout(2500);
    let cursor: string | undefined;
    try {
      do {
        const page = await this.client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: PREFIX,
            ContinuationToken: cursor,
            MaxKeys: 1000,
          }),
          { abortSignal },
        );
        for (const { Key, ETag } of page.Contents ?? []) {
          if (!Key?.endsWith('.webp') || !ETag) continue;
          const id = Key.slice(PREFIX.length, -5);
          if (isUUID(id)) next.set(id, ETag.replaceAll('"', ''));
        }
        cursor = page.NextContinuationToken;
      } while (cursor);
      this.versions = next;
    } catch {
      this.logger.warn(
        'R2 no disponible. Se conserva el último índice de fotos.',
      );
    } finally {
      this.expires = Date.now() + 30_000;
      this.refreshing = undefined;
    }
  }

  async applyVersions(products: ProductEntity[]) {
    if (!this.reader || !products.length) return;
    if (this.client && Date.now() >= this.expires) {
      this.refreshing ??= this.refresh();
      await this.refreshing;
    }
    for (const product of products) {
      product.photoVersion = this.versions.get(product.id);
    }
  }
}
