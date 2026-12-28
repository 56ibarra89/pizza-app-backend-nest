import { PrismaCustomersRepository } from '../customers/repositories/prisma-customers.repository';
import { SyncConfigService } from './services/sync-config.service';
import { SyncOutboxWriterService } from './services/sync-outbox-writer.service';
import { SyncReceiverService } from './services/sync-receiver.service';
import { SyncStatusService } from './services/sync-status.service';

const values: Record<string, string> = {
  SYNC_ROLE: 'sender',
  SYNC_ORIGIN_ID: 'local-primary',
  SYNC_OUTBOX_ENABLED: 'true',
  SYNC_REMOTE_URL: 'https://nube.example',
  SYNC_SHARED_TOKEN: 'x'.repeat(40),
};
const config = (overrides: Record<string, string> = {}) =>
  new SyncConfigService({
    get: (key: string) => ({ ...values, ...overrides })[key],
  } as never);

const now = new Date('2026-12-25T18:00:00.000Z');
const contact = { isDefault: true, lastUsed: now, createdAt: now };
const customerRow = {
  id: 'cliente-1',
  name: 'Ana',
  phone: '8888-0000',
  createdAt: now,
  updatedAt: now,
  phones: [{ id: 'tel-1', phone: '8888-0000', ...contact }],
  addresses: [{ id: 'dir-1', address: 'Calle 1', ...contact }],
};

describe('Sincronización de clientes', () => {
  describe('cola del servidor local', () => {
    function local() {
      const tx = {
        $queryRaw: jest.fn(),
        syncOutboxEvent: { create: jest.fn() },
        customer: {
          create: jest.fn().mockResolvedValue(customerRow),
          update: jest.fn(),
          delete: jest.fn(),
          findUnique: jest.fn().mockResolvedValue(customerRow),
          findUniqueOrThrow: jest.fn().mockResolvedValue(customerRow),
        },
      };
      const repository = new PrismaCustomersRepository(
        { $transaction: (work: (t: unknown) => unknown) => work(tx) } as never,
        new SyncOutboxWriterService(config()),
      );
      const event = () => tx.syncOutboxEvent.create.mock.calls[0][0].data;
      return { tx, repository, event };
    }

    it('registra el alta con teléfonos y direcciones', async () => {
      const { repository, event } = local();
      await repository.create({ name: 'Ana', phone: '8888-0000' });
      expect(event()).toMatchObject({
        entityType: 'CUSTOMER',
        entityId: 'cliente-1',
        operation: 'UPSERT',
        payload: {
          name: 'Ana',
          phones: [{ id: 'tel-1', phone: '8888-0000', isDefault: true }],
          addresses: [{ id: 'dir-1', address: 'Calle 1' }],
        },
      });
    });

    it('usa la hora del cambio como versión al editar', async () => {
      const { repository, event } = local();
      await repository.updateById('cliente-1', { name: 'Ana María' });
      expect(event().operation).toBe('UPSERT');
      expect(event().entityVersionAt.getTime()).toBeGreaterThan(now.getTime());
    });

    it('registra la eliminación', async () => {
      const { tx, repository, event } = local();
      await repository.deleteById('cliente-1');
      expect(tx.customer.delete).toHaveBeenCalled();
      expect(event()).toMatchObject({
        entityType: 'CUSTOMER',
        operation: 'DELETE',
      });
    });
  });

  describe('recepción en la nube', () => {
    function cloud() {
      const contacts = () => ({ deleteMany: jest.fn(), createMany: jest.fn() });
      const tx = {
        syncOriginCheckpoint: {
          findUnique: jest.fn().mockResolvedValue(null),
          upsert: jest.fn(),
        },
        syncReceipt: {
          findMany: jest.fn().mockResolvedValue([]),
          create: jest.fn(),
        },
        syncEntityVersion: {
          findUnique: jest.fn().mockResolvedValue(null),
          upsert: jest.fn(),
        },
        customer: { upsert: jest.fn(), deleteMany: jest.fn() },
        customerPhone: contacts(),
        customerAddress: contacts(),
      };
      const receiver = new SyncReceiverService({
        $transaction: (work: (t: unknown) => unknown) => work(tx),
      } as never);
      Object.assign(receiver, {
        logger: { warn: jest.fn(), error: jest.fn() },
      });
      const receive = (operation: 'UPSERT' | 'DELETE', payload: unknown) =>
        receiver.receiveBatch({
          contractVersion: 1,
          originId: 'local-primary',
          generation: 1,
          sentAt: now.toISOString(),
          events: [
            {
              eventId: 'event-1',
              sequenceNumber: 1,
              schemaVersion: 1,
              entityType: 'CUSTOMER',
              entityId: 'cliente-1',
              operation,
              entityVersionAt: now.toISOString(),
              businessDate: '2026-12-25',
              payload: payload as Record<string, unknown>,
            },
          ],
        });
      return { tx, receive };
    }
    const payload = JSON.parse(JSON.stringify(customerRow)) as unknown;

    it('reemplaza teléfonos y direcciones por los del local', async () => {
      const { tx, receive } = cloud();
      expect((await receive('UPSERT', payload)).confirmedEventIds).toEqual([
        'event-1',
      ]);
      expect(tx.customer.upsert.mock.calls[0][0].create).toMatchObject({
        id: 'cliente-1',
        name: 'Ana',
      });
      const where = { customerId: 'cliente-1' };
      expect(tx.customerPhone.deleteMany).toHaveBeenCalledWith({ where });
      expect(tx.customerAddress.createMany.mock.calls[0][0].data).toEqual([
        expect.objectContaining({ ...where, address: 'Calle 1' }),
      ]);
    });

    it('elimina el cliente', async () => {
      const { tx, receive } = cloud();
      await receive('DELETE', { id: 'cliente-1', deleted: true });
      expect(tx.customer.deleteMany).toHaveBeenCalledWith({
        where: { id: 'cliente-1' },
      });
      expect(tx.customer.upsert).not.toHaveBeenCalled();
    });

    it('no revela datos del cliente si falla', async () => {
      const { tx, receive } = cloud();
      tx.customer.upsert.mockRejectedValue(new Error('address: Calle 1'));
      const result = await receive('UPSERT', payload);
      expect(result.rejectedEvents).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain('Calle 1');
    });
  });
});

describe('Estado del otro servidor', () => {
  const status = (probe: jest.Mock, env: Record<string, string> = {}) =>
    new SyncStatusService(
      {} as never,
      config(env),
      {} as never,
      {
        probeRemoteAuthority: probe,
      } as never,
    ).getPeerStatus();

  it('informa el modo de la nube', async () => {
    const probe = jest.fn().mockResolvedValue({
      operationalMode: 'read_only_query',
      writeEnabled: false,
    });
    await expect(status(probe)).resolves.toMatchObject({
      configured: true,
      reachable: true,
      operationalMode: 'read_only_query',
      writeEnabled: false,
    });
  });

  it('compara la clave interna sin revelarla', async () => {
    const shares = (remote: unknown, env: Record<string, string> = {}) =>
      new SyncStatusService(
        {} as never,
        config(env),
        {} as never,
        { probeRemoteAuthority: () => remote } as never,
        { pepperFingerprint: () => 'huella' } as never,
      ).sharesCredentialKey();
    const cloud = (credentialKeyFingerprint?: string) =>
      Promise.resolve({ credentialKeyFingerprint });

    await expect(shares(cloud('huella'))).resolves.toBe(true);
    await expect(shares(cloud('otra'))).resolves.toBe(false);
    // Una nube anterior, sin internet o sin nube no son un error de configuración.
    await expect(shares(cloud())).resolves.toBeNull();
    await expect(
      shares(Promise.reject(new Error('sin internet'))),
    ).resolves.toBeNull();
    await expect(
      shares(cloud('otra'), { SYNC_REMOTE_URL: '' }),
    ).resolves.toBeNull();
  });

  it('distingue sin conexión de sin configurar', async () => {
    const probe = jest.fn().mockRejectedValue(new Error('sin internet'));
    await expect(status(probe)).resolves.toMatchObject({
      configured: true,
      reachable: false,
      operationalMode: null,
    });
    probe.mockClear();
    await expect(
      status(probe, { SYNC_ROLE: 'receiver', SYNC_REMOTE_URL: '' }),
    ).resolves.toMatchObject({ configured: false, reachable: false });
    expect(probe).not.toHaveBeenCalled();
  });
});
