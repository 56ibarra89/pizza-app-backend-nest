import type { SyncEventEnvelopeDto } from './dto/sync-batch.dto';
import type { UserSyncPayloadV1 } from './entities/sync-payload.types';
import { SyncConfigService } from './services/sync-config.service';
import { SyncOutboxWriterService } from './services/sync-outbox-writer.service';
import { SyncReceiverService } from './services/sync-receiver.service';
import { SyncSenderService } from './services/sync-sender.service';
import { PinHasherService } from '../common/security/pin-hasher.service';

const config = (overrides: Record<string, string> = {}) => {
  const values: Record<string, string> = {
    SYNC_ROLE: 'sender',
    SYNC_ORIGIN_ID: 'local-primary',
    SYNC_OUTBOX_ENABLED: 'true',
    SYNC_REMOTE_URL: 'https://nube.example',
    SYNC_SHARED_TOKEN: 'x'.repeat(40),
    ...overrides,
  };
  return new SyncConfigService({ get: (key: string) => values[key] } as never);
};
const hasher = (pepper: string) =>
  new PinHasherService({ get: () => pepper.repeat(40) } as never);

const userRow = {
  id: 'user-1',
  username: 'fran',
  email: 'fran@example.com',
  firstName: 'Fran',
  lastName: 'Prueba',
  role: 'ADMIN',
  isActive: true,
  themePreference: 'dark',
  workDays: ['MONDAY'],
  createdAt: new Date('2026-12-01T00:00:00Z'),
  accessRole: { code: 'admin' },
  extraDays: [{ date: new Date('2026-12-25T00:00:00Z'), notes: 'Navidad' }],
  waiterZoneAssignments: [{ day: 'MONDAY', floor: 1 }],
  kitchenAssignments: [{ kitchenId: 'kitchen-1', dayOfWeek: 'MONDAY' }],
};

describe('Sincronización de usuarios y roles', () => {
  describe('cola del servidor local', () => {
    const outboxTx = () => ({
      syncOutboxEvent: { create: jest.fn() },
      user: { findUnique: jest.fn().mockResolvedValue(userRow) },
    });

    it('registra el usuario sin leer ni guardar credenciales', async () => {
      const tx = outboxTx();
      await new SyncOutboxWriterService(config()).recordUserById(
        tx as never,
        'user-1',
      );
      const { select } = tx.user.findUnique.mock.calls[0][0];
      expect(Object.keys(select)).not.toEqual(
        expect.arrayContaining(['passwordHash']),
      );
      const { data } = tx.syncOutboxEvent.create.mock.calls[0][0];
      expect(data).toMatchObject({
        entityType: 'USER',
        entityId: 'user-1',
        payload: { username: 'fran', accessRoleCode: 'admin' },
      });
      expect(JSON.stringify(data)).not.toMatch(/hash|pinLookup|credentials/i);
    });

    it.each([
      [
        'sólo se envía catálogo',
        {
          SYNC_REMOTE_URL: '',
          SYNC_CATALOG_REMOTE_URL: 'https://nube.example',
        },
      ],
      ['el servidor es la nube', { SYNC_ROLE: 'receiver' }],
      ['el servidor es bidireccional', { SYNC_ROLE: 'bidirectional' }],
    ])('no registra cuentas cuando %s', async (_case, env) => {
      const tx = outboxTx();
      const writer = new SyncOutboxWriterService(config(env));
      await writer.recordUserById(tx as never, 'user-1');
      await writer.recordUserDeletion(tx as never, 'user-1');
      await writer.recordAccessRoleDeletion(tx as never, 'rol');
      expect(tx.syncOutboxEvent.create).not.toHaveBeenCalled();
    });
  });

  it('agrega las credenciales cifradas sólo al enviar', async () => {
    const row = {
      id: 'event-1',
      sequenceNumber: 1n,
      originId: 'local-primary',
      generation: 1,
      schemaVersion: 1,
      entityType: 'USER',
      entityId: 'user-1',
      operation: 'UPSERT',
      entityVersionAt: new Date(),
      businessDate: '2026-12-24',
      payload: { id: 'user-1', username: 'fran' },
      attempts: 0,
      nextRetryAt: new Date(0),
    };
    const pinHasher = hasher('a');
    const sender = new SyncSenderService(
      {
        syncOutboxEvent: {
          findMany: jest.fn().mockResolvedValueOnce([row]),
          findFirst: jest.fn().mockResolvedValue(null),
          updateMany: jest.fn(),
        },
        user: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'user-1',
              passwordHash: 'hash-clave',
              pinHash: 'hash-pin',
              pinLookup: 'indice-pin',
              secondFactorSecret: 'v1.cifrado',
              secondFactorRecovery: ['huella'],
            },
          ]),
        },
      } as never,
      config(),
      undefined,
      pinHasher,
    );
    const sendBatch = jest.fn().mockResolvedValue({
      confirmedEventIds: ['event-1'],
    });
    sender.setTransportForTesting({ sendBatch });
    await sender.flushPendingBatches(1);
    expect(sendBatch.mock.calls[0][2].events[0].payload.credentials).toEqual({
      passwordHash: 'hash-clave',
      pinHash: 'hash-pin',
      pinLookup: 'indice-pin',
      pinPepperFingerprint: pinHasher.pepperFingerprint(),
      secondFactor: { secret: 'v1.cifrado', recovery: ['huella'] },
    });
    expect(row.payload).not.toHaveProperty('credentials');
  });

  describe('recepción en la nube', () => {
    const cloudHasher = hasher('a');
    const payload = (
      overrides: Partial<UserSyncPayloadV1> = {},
    ): UserSyncPayloadV1 => ({
      id: 'user-1',
      username: 'fran',
      email: 'fran@example.com',
      firstName: 'Fran',
      lastName: 'Prueba',
      role: 'ADMIN',
      accessRoleCode: 'admin',
      isActive: true,
      themePreference: 'dark',
      workDays: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      extraDays: [],
      waiterZones: [],
      kitchenAssignments: [],
      credentials: {
        passwordHash: 'clave-local',
        pinHash: 'pin-local',
        pinLookup: 'indice-local',
        pinPepperFingerprint: cloudHasher.pepperFingerprint(),
      },
      ...overrides,
    });
    const replaceable = () => ({
      deleteMany: jest.fn(),
      createMany: jest.fn(),
    });

    function cloud(existing: Record<string, unknown> | null = null) {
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
        accessRole: {
          findUnique: jest.fn().mockResolvedValue({ id: 'rol-nube' }),
          upsert: jest.fn().mockResolvedValue({ id: 'rol-nube' }),
          deleteMany: jest.fn(),
        },
        permission: { findMany: jest.fn().mockResolvedValue([]) },
        rolePermission: replaceable(),
        user: {
          findUnique: jest.fn().mockResolvedValue(existing),
          findFirst: jest.fn().mockResolvedValue(null),
          upsert: jest.fn(),
          update: jest.fn(),
          updateMany: jest.fn(),
          deleteMany: jest.fn(),
        },
        userExtraDay: replaceable(),
        waiterZoneAssignment: replaceable(),
        cookKitchenAssignment: replaceable(),
        kitchen: { findMany: jest.fn().mockResolvedValue([]) },
      };
      const receiver = new SyncReceiverService(
        { $transaction: (work: (t: unknown) => unknown) => work(tx) } as never,
        cloudHasher,
      );
      Object.assign(receiver, {
        logger: { warn: jest.fn(), error: jest.fn() },
      });
      const receive = (
        body: object,
        event: Partial<SyncEventEnvelopeDto> = {},
      ) =>
        receiver.receiveBatch({
          contractVersion: 1,
          originId: 'local-primary',
          generation: 1,
          sentAt: new Date().toISOString(),
          events: [
            {
              eventId: 'event-1',
              sequenceNumber: 1,
              schemaVersion: 1,
              entityType: 'USER',
              entityId: 'user-1',
              operation: 'UPSERT',
              entityVersionAt: new Date().toISOString(),
              businessDate: '2026-12-24',
              payload: body as Record<string, unknown>,
              ...event,
            },
          ],
        });
      return { tx, receive };
    }

    const sameAccount = {
      role: 'ADMIN',
      accessRoleId: 'rol-nube',
      isActive: true,
      passwordHash: 'clave-local',
      pinHash: 'pin-local',
    };

    it('crea la cuenta con el mismo id y el rol propio de la nube', async () => {
      const { tx, receive } = cloud();
      expect((await receive(payload())).confirmedEventIds).toEqual(['event-1']);
      expect(tx.user.upsert.mock.calls[0][0].create).toMatchObject({
        id: 'user-1',
        accessRoleId: 'rol-nube',
        passwordHash: 'clave-local',
        pinLookup: 'indice-local',
      });
    });

    it('no replica el PIN con otra clave ni borra credenciales ausentes', async () => {
      const { tx, receive } = cloud(sameAccount);
      await receive(
        payload({
          credentials: {
            passwordHash: null,
            pinHash: 'pin-local',
            pinLookup: 'indice-local',
            pinPepperFingerprint: hasher('b').pepperFingerprint(),
          },
        }),
      );
      const { update } = tx.user.upsert.mock.calls[0][0];
      for (const field of ['passwordHash', 'pinHash', 'pinLookup']) {
        expect(update).not.toHaveProperty(field);
      }
    });

    it.each([
      ['conserva las sesiones si sólo cambia el nombre', payload(), false],
      ['cierra las sesiones al desactivar', payload({ isActive: false }), true],
      [
        'cierra las sesiones al cambiar la contraseña',
        payload({
          credentials: {
            passwordHash: 'otra',
            pinHash: null,
            pinLookup: null,
            pinPepperFingerprint: null,
          },
        }),
        true,
      ],
    ])('%s', async (_case, body, closesSessions) => {
      const { tx, receive } = cloud(sameAccount);
      await receive(body);
      expect('tokenVersion' in tx.user.upsert.mock.calls[0][0].update).toBe(
        closesSessions,
      );
    });

    describe('código del teléfono', () => {
      const receiveSecondFactor = async (
        current: string | null,
        secondFactor?: { secret: string | null; recovery: string[] },
        pepper = 'a',
      ) => {
        const { tx, receive } = cloud({
          ...sameAccount,
          secondFactorSecret: current,
        });
        await receive(
          payload({
            credentials: {
              passwordHash: 'clave-local',
              pinHash: null,
              pinLookup: null,
              pinPepperFingerprint: hasher(pepper).pepperFingerprint(),
              secondFactor,
            },
          }),
        );
        return tx.user.upsert.mock.calls[0][0].update as Record<
          string,
          unknown
        >;
      };

      it('al activarlo llega a la nube y cierra las sesiones abiertas', async () => {
        expect(
          await receiveSecondFactor(null, { secret: 'v1.a', recovery: ['h'] }),
        ).toMatchObject({
          secondFactorSecret: 'v1.a',
          secondFactorLastStep: null,
          secondFactorRecovery: ['h'],
          tokenVersion: { increment: 1 },
        });
      });

      it('al quitarlo en el negocio también se quita en la nube', async () => {
        expect(
          await receiveSecondFactor('v1.a', { secret: null, recovery: [] }),
        ).toMatchObject({
          secondFactorSecret: null,
          secondFactorRecovery: [],
        });
      });

      it.each([
        ['no cambió', { secret: 'v1.a', recovery: ['usado'] }, 'a'],
        ['el origen es una versión anterior', undefined, 'a'],
        ['la clave es de otro PIN_PEPPER', { secret: 'v1.b', recovery: [] }, 'b'],
      ])('conserva el de la nube si %s', async (_case, incoming, pepper) => {
        const update = await receiveSecondFactor('v1.a', incoming, pepper);
        for (const field of [
          'secondFactorSecret',
          'secondFactorRecovery',
          'tokenVersion',
        ]) {
          expect(update).not.toHaveProperty(field);
        }
      });
    });

    it('aparta y desactiva otra cuenta con el mismo nombre de usuario', async () => {
      const { tx, receive } = cloud();
      tx.user.findFirst.mockResolvedValue({ id: 'abcdef-otra' });
      await receive(payload());
      expect(tx.user.update).toHaveBeenCalledWith({
        where: { id: 'abcdef-otra' },
        data: {
          username: 'fran__old_abcdef',
          isActive: false,
          tokenVersion: { increment: 1 },
        },
      });
    });

    it('rechaza el evento sin revelar credenciales en el error', async () => {
      const { tx, receive } = cloud();
      tx.user.upsert.mockRejectedValue(new Error('passwordHash: clave-local'));
      const result = await receive(payload());
      expect(result.rejectedEvents).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain('clave-local');
    });

    it('rechaza usuarios con un rol que la nube no tiene', async () => {
      const { tx, receive } = cloud();
      tx.accessRole.findUnique.mockResolvedValue(null as never);
      const result = await receive(payload({ accessRoleCode: 'gerente' }));
      expect(result.rejectedEvents[0].error).toContain('gerente');
      expect(tx.user.upsert).not.toHaveBeenCalled();
    });

    it('reemplaza los permisos del rol y cierra las sesiones afectadas', async () => {
      const { tx, receive } = cloud();
      tx.accessRole.findUnique.mockResolvedValue({
        id: 'rol-nube',
        isActive: true,
        permissions: [{ permission: { code: 'orders.read' } }],
        _count: { users: 1 },
      } as never);
      tx.permission.findMany.mockResolvedValue([
        { id: 'p2', code: 'cash.read' },
      ]);
      await receive(
        {
          code: 'gerente',
          name: 'Gerente',
          description: null,
          baseRole: 'CAJERO',
          isSystem: false,
          isActive: true,
          permissionCodes: ['cash.read'],
        },
        { entityType: 'ACCESS_ROLE', entityId: 'gerente' },
      );
      expect(tx.rolePermission.createMany).toHaveBeenCalledWith({
        data: [{ roleId: 'rol-nube', permissionId: 'p2' }],
      });
      expect(tx.user.updateMany).toHaveBeenCalledWith({
        where: { accessRoleId: 'rol-nube' },
        data: { tokenVersion: { increment: 1 } },
      });
    });
  });
});
