import { ConfigService } from '@nestjs/config';
import { S3Client } from '@aws-sdk/client-s3';
import type { ProductEntity } from '../entities/product.entity';
import { ProductPhotoSyncService } from './product-photo-sync.service';
import { R2ProductPhotoStore } from './r2-product-photo.store';

const id = '00000000-0000-4000-8000-000000000001';
const job = { productId: id, revision: 'a', version: 'v1', attempts: 0 };

function setup() {
  const photos = {
    pending: jest.fn().mockResolvedValue([job]),
    claim: jest.fn().mockResolvedValue(true),
    finish: jest.fn(),
  };
  const local = { read: jest.fn().mockResolvedValue(Buffer.from('webp')) };
  const remote = { publisher: true, publish: jest.fn() };
  const state = {
    nodeRole: 'sender',
    operationalMode: 'local',
    writeEnabled: true,
  };
  const worker = new ProductPhotoSyncService(
    photos as never,
    local as never,
    remote as never,
    { getSnapshot: () => state } as never,
  );
  return { worker, photos, local, remote, state };
}

describe('Publicación de fotos en R2', () => {
  afterEach(() => jest.restoreAllMocks());

  it('aplaza un fallo y procesa el retiro siguiente sin abrir archivos', async () => {
    const { worker, photos, local, remote } = setup();
    const removal = { ...job, productId: 'other', version: null };
    photos.pending.mockResolvedValue([job, removal]);
    remote.publish.mockRejectedValueOnce(new Error('offline'));
    const now = Date.now();
    await worker.flush();
    expect(local.read).toHaveBeenCalledTimes(1);
    expect(remote.publish).toHaveBeenLastCalledWith('other', null);
    expect(photos.finish.mock.calls[0][1].getTime()).toBeGreaterThanOrEqual(
      now + 15_000,
    );
    expect(photos.finish).toHaveBeenLastCalledWith(removal);
  });

  it('no trata un WebP local perdido como eliminación', async () => {
    const { worker, photos, local, remote } = setup();
    local.read.mockRejectedValue(new Error('missing'));
    await worker.flush();
    expect(remote.publish).not.toHaveBeenCalled();
    expect(photos.finish).toHaveBeenCalledWith(job, expect.any(Date));
  });

  it('omite nodos aislados, lectores, trabajos ya tomados y ciclos concurrentes', async () => {
    const { worker, photos, remote, state } = setup();
    state.operationalMode = 'recovery';
    await worker.flush();
    state.operationalMode = 'local';
    remote.publisher = false;
    await worker.flush();
    expect(photos.pending).not.toHaveBeenCalled();
    remote.publisher = true;
    photos.claim.mockResolvedValueOnce(false);
    await worker.flush();
    expect(remote.publish).not.toHaveBeenCalled();
    await Promise.all([worker.flush(), worker.flush()]);
    expect(remote.publish).toHaveBeenCalledTimes(1);
    expect(photos.finish).toHaveBeenCalledWith(job);
  });

  it('comparte un índice paginado entre consultas y conserva el catálogo sin red', async () => {
    const reader = new R2ProductPhotoStore(
      new ConfigService({
        R2_PHOTO_MODE: 'reader',
        R2_PHOTO_CREDENTIAL_FILE: '',
        R2_ACCOUNT_ID: 'a'.repeat(32),
        R2_BUCKET_NAME: 'bucket',
        R2_ACCESS_KEY_ID: 'test',
        R2_SECRET_ACCESS_KEY: 'test',
      }),
    );
    const send = jest
      .spyOn(S3Client.prototype, 'send')
      .mockResolvedValueOnce({ NextContinuationToken: 'page2' } as never)
      .mockResolvedValueOnce({
        Contents: [
          { Key: 'product-photos/v1/' + id + '.webp', ETag: '"version"' },
        ],
      } as never)
      .mockRejectedValueOnce(new Error('offline') as never);
    const first = { id } as ProductEntity;
    const second = { id } as ProductEntity;
    await Promise.all([
      reader.applyVersions([first]),
      reader.applyVersions([second]),
    ]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(first.photoVersion).toBe('version');
    expect(second.photoVersion).toBe('version');
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    const third = { id } as ProductEntity;
    await reader.applyVersions([third]);
    expect(send).toHaveBeenCalledTimes(3);
    expect(third.photoVersion).toBe('version');
    await expect(reader.publish(id, null)).rejects.toThrow();
    reader.onModuleDestroy();
  });
});
