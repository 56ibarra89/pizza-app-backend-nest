import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import type { R2Credentials } from '../common/security/r2-credentials';

const PREFIX = 'respaldos/v1/';
const SUFFIX = '.enc';

export interface CloudBackupCopy {
  filename: string;
  sizeBytes: number;
  updatedAt: Date | null;
}

/** Copias cifradas en un cubo privado de Cloudflare R2. Nunca borra ni reemplaza. */
export class CloudBackupStore {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  /** Devuelve `null` si falta un dato o no tiene la forma esperada. */
  static open(
    credentials: R2Credentials,
    endpoint?: string,
  ): CloudBackupStore | null {
    const {
      R2_ACCOUNT_ID: account,
      R2_BUCKET_NAME: bucket,
      R2_ACCESS_KEY_ID: accessKeyId,
      R2_SECRET_ACCESS_KEY: secretAccessKey,
    } = credentials;
    if (
      !account ||
      !/^[a-f0-9]{32}$/i.test(account) ||
      !bucket ||
      !accessKeyId ||
      !secretAccessKey
    ) {
      return null;
    }
    const client = new S3Client({
      region: 'auto',
      endpoint: endpoint ?? `https://${account}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      maxAttempts: 1,
    });
    return new CloudBackupStore(client, bucket);
  }

  async list(): Promise<CloudBackupCopy[]> {
    const copies: CloudBackupCopy[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: PREFIX,
          ContinuationToken: cursor,
        }),
        { abortSignal: AbortSignal.timeout(20_000) },
      );
      for (const { Key, Size, LastModified } of page.Contents ?? []) {
        if (!Key?.endsWith(SUFFIX) || !Size) continue;
        copies.push({
          filename: Key.slice(PREFIX.length, -SUFFIX.length),
          sizeBytes: Size,
          updatedAt: LastModified ?? null,
        });
      }
      cursor = page.NextContinuationToken;
    } while (cursor);
    return copies;
  }

  async put(filename: string, encrypted: Buffer): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: PREFIX + filename + SUFFIX,
        Body: encrypted,
        ContentType: 'application/octet-stream',
        // R2 rechaza la carga si llegó distinta.
        ContentMD5: createHash('md5').update(encrypted).digest('base64'),
      }),
      { abortSignal: AbortSignal.timeout(120_000) },
    );
  }

  async get(filename: string): Promise<Buffer> {
    const result = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: PREFIX + filename + SUFFIX,
      }),
      { abortSignal: AbortSignal.timeout(120_000) },
    );
    if (!result.Body) throw new Error('La copia llegó vacía');
    return Buffer.from(await result.Body.transformToByteArray());
  }

  close(): void {
    this.client.destroy();
  }
}
