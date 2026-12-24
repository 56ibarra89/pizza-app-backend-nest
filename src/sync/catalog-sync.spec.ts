import { ConfigService } from '@nestjs/config';
import { PrismaProductsRepository } from '../products/repositories/prisma-products.repository';
import { SyncConfigService } from './services/sync-config.service';
import { SyncOutboxWriterService } from './services/sync-outbox-writer.service';
import { SyncSenderService } from './services/sync-sender.service';
import { WriteAuthorityService } from './services/write-authority.service';

function config(overrides: Record<string, string> = {}) {
  return new SyncConfigService(
    new ConfigService({
      SYNC_ROLE: 'sender',
      SYNC_ORIGIN_ID: 'catalog-test',
      SYNC_GENERATION: '1',
      SYNC_OUTBOX_ENABLED: 'true',
      SYNC_CATALOG_REMOTE_URL: 'https://example.invalid/',
      SYNC_CATALOG_TOKEN: 'x'.repeat(32),
      POS_OPERATIONAL_MODE: 'local',
      ...overrides,
    }),
  );
}

describe('Envío exclusivo de catálogo', () => {
  it('revierte una edición si no puede encolarla en la misma transacción', async () => {
    const tx = {
      category: { update: jest.fn().mockResolvedValue({ id: 'cat' }) },
      categoryExtra: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const recordCategoryById = jest
      .fn()
      .mockRejectedValue(new Error('sin espacio'));
    const prisma = {
      $transaction: jest.fn((write: (client: typeof tx) => Promise<unknown>) =>
        write(tx),
      ),
    };
    const repo = new PrismaProductsRepository(
      prisma as never,
      {
        isTransactionalOutboxActive: () => true,
        recordCategoryById,
      } as never,
    );
    await expect(repo.deleteCategoryExtra('cat', 'extra')).rejects.toThrow(
      'sin espacio',
    );
    expect(tx.categoryExtra.deleteMany).toHaveBeenCalledTimes(1);
    expect(recordCategoryById).toHaveBeenCalledWith(tx, 'cat');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('separa el destino de catálogo de la autoridad y de la sincronización completa', async () => {
    const sync = config();
    expect(sync.getSenderBaseUrl()).toBe('https://example.invalid');
    expect(sync.getRemoteBaseUrl()).toBeNull();
    expect(sync.isSenderEnabled()).toBe(true);
    expect(config({ SYNC_CATALOG_TOKEN: '' }).isSenderEnabled()).toBe(false);
    expect(sync.isReceiverEnabled()).toBe(false);
    expect(() =>
      config({ SYNC_REMOTE_URL: 'https://other.invalid' }).isSenderEnabled(),
    ).toThrow();
    expect(() =>
      config({
        SYNC_CATALOG_REMOTE_URL: 'http://example.invalid',
      }).isSenderEnabled(),
    ).toThrow();
    const probe = jest.fn();
    const authority = new WriteAuthorityService({} as never, sync);
    const state = await authority.initializeAuthorityOnStartup({
      remoteProbeFn: probe,
    });
    expect(probe).not.toHaveBeenCalled();
    expect(state.writeEnabled).toBe(true);
    expect(config({ SYNC_CATALOG_REMOTE_URL: '' }).getOutboxScope()).toEqual(
      {},
    );
  });

  it('omite pedidos, mesas y configuraciones ajenas antes de consultar sus datos', async () => {
    const writer = new SyncOutboxWriterService(config());
    const create = jest.fn();
    const findUnique = jest.fn().mockResolvedValue({
      id: 'packaging_sizes',
      createdAt: new Date(),
      updatedAt: new Date(),
      data: { sizes: [] },
    });
    const tx = {
      syncOutboxEvent: { create },
      appConfig: { findUnique },
    } as never;
    await writer.recordOrderDeletion(tx, 'order');
    await writer.recordMesaDeletion(tx, 'mesa');
    await writer.recordAppConfigById(tx, 'floors_config');
    expect(findUnique).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    await writer.recordAppConfigById(tx, 'packaging_sizes');
    await writer.recordKitchenDeletion(tx, 'kitchen');
    expect(create.mock.calls.map(([arg]) => arg.data.entityId)).toEqual([
      'packaging_sizes',
      'kitchen',
    ]);
  });

  it('filtra la cola previa y no adelanta productos durante un corte', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { entityType: 'CATEGORY', nextRetryAt: new Date(Date.now() + 60_000) },
      { entityType: 'PRODUCT', nextRetryAt: new Date(0) },
    ]);
    const sender = new SyncSenderService(
      { syncOutboxEvent: { findMany } } as never,
      config(),
    );
    const sendBatch = jest.fn();
    sender.setTransportForTesting({ sendBatch });
    await sender.handleScheduledFlush();
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      originId: 'catalog-test',
      OR: [
        { entityType: { in: ['KITCHEN', 'CATEGORY', 'PRODUCT'] } },
        { entityType: 'APP_CONFIG', entityId: 'packaging_sizes' },
      ],
    });
    expect(sendBatch).not.toHaveBeenCalled();
  });
});
