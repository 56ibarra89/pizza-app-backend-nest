import {
  BadRequestException,
  ConflictException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  deriveSecondFactorKey,
  hashRecoveryCode,
  sealSecondFactorSecret,
  secondFactorCodeAt,
} from '../../common/security/second-factor';
import { toAuditJson } from '../../system-logs/audit/audit-value.util';
import { SecondFactorService } from './second-factor.service';

const PEPPER = 'pepper-de-prueba-con-mas-de-32-caracteres';
const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const key = deriveSecondFactorKey(PEPPER);
const currentCode = () =>
  secondFactorCodeAt(SECRET, Math.floor(Date.now() / 30_000));

describe('SecondFactorService', () => {
  const initialEnv = { ...process.env };
  let row: {
    secondFactorSecret: string | null;
    secondFactorLastStep: number | null;
    secondFactorRecovery: string[];
  };
  let passwordHash: string | undefined;
  let sharesCredentialKey: boolean | null;

  const create = () => {
    const repo = {
      findById: jest.fn(() =>
        Promise.resolve({
          id: 'u1',
          username: 'fran',
          passwordHash,
          secondFactorEnabled: Boolean(row.secondFactorSecret),
        }),
      ),
      update: jest.fn((_id: string, data: Partial<typeof row>) => {
        Object.assign(row, data);
        return Promise.resolve();
      }),
    };
    const prisma = {
      user: {
        findUnique: jest.fn(() => Promise.resolve(row)),
        updateMany: jest.fn(
          ({ data }: { data: { secondFactorLastStep: number } }) => {
            const fresh =
              row.secondFactorLastStep === null ||
              row.secondFactorLastStep < data.secondFactorLastStep;
            if (fresh) Object.assign(row, data);
            return Promise.resolve({ count: fresh ? 1 : 0 });
          },
        ),
      },
      $executeRaw: jest.fn((_sql: unknown, hash: string) => {
        const before = row.secondFactorRecovery.length;
        row.secondFactorRecovery = row.secondFactorRecovery.filter(
          (item) => item !== hash,
        );
        return Promise.resolve(before - row.secondFactorRecovery.length);
      }),
    };
    const service = new SecondFactorService(
      { get: () => PEPPER } as never,
      prisma as never,
      {
        verify: (value: string) => Promise.resolve(value === 'Correcta1!'),
      } as never,
      repo as never,
      {
        sharesCredentialKey: () => Promise.resolve(sharesCredentialKey),
      } as never,
    );
    return { service, repo };
  };
  const activate = () => {
    row.secondFactorSecret = sealSecondFactorSecret(SECRET, 'u1', key);
  };

  beforeEach(() => {
    delete process.env.DYNO;
    process.env.SYNC_ROLE = 'sender';
    passwordHash = 'hash';
    sharesCredentialKey = true;
    row = {
      secondFactorSecret: null,
      secondFactorLastStep: null,
      secondFactorRecovery: [],
    };
  });
  afterAll(() => {
    process.env = initialEnv;
  });

  it('no se activa si la nube no podría leerlo, pero sí sin conexión', async () => {
    const { service } = create();
    sharesCredentialKey = false;
    await expect(service.prepare('u1', 'Correcta1!')).rejects.toBeInstanceOf(
      ConflictException,
    );
    sharesCredentialKey = null;
    await expect(service.prepare('u1', 'Correcta1!')).resolves.toHaveProperty(
      'secret',
    );
  });

  it('preparar no guarda nada y exige la contraseña', async () => {
    const { service, repo } = create();
    await expect(service.prepare('u1', 'mala')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    const prepared = await service.prepare('u1', 'Correcta1!');
    expect(prepared.secretUri).toContain('fran');
    expect(JSON.stringify(toAuditJson(prepared))).not.toContain(
      prepared.secret,
    );
    expect(repo.update).not.toHaveBeenCalled();
    passwordHash = undefined;
    await expect(service.prepare('u1', 'Correcta1!')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('activa con un código correcto y guarda todo cifrado', async () => {
    const { service, repo } = create();
    const dto = { currentPassword: 'Correcta1!', secret: SECRET };
    await expect(
      service.enable('u1', { ...dto, passcode: '000000' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.update).not.toHaveBeenCalled();

    const { recoveryCodes } = await service.enable('u1', {
      ...dto,
      passcode: currentCode(),
    });
    expect(recoveryCodes).toHaveLength(8);
    const audited = JSON.stringify(
      toAuditJson({ recoveryCodes, passcode: '123456' }),
    );
    for (const value of [...recoveryCodes, '123456']) {
      expect(audited).not.toContain(value);
    }
    const stored = JSON.stringify(row);
    for (const value of [SECRET, ...recoveryCodes]) {
      expect(stored).not.toContain(value);
    }
    await expect(
      service.enable('u1', { ...dto, passcode: currentCode() }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('cada código sirve una sola vez', async () => {
    const { service } = create();
    activate();
    row.secondFactorRecovery = [hashRecoveryCode('ABCDE-FGHIJ', key)];
    const code = currentCode();
    expect(await service.verify('u1', code)).toBe(true);
    expect(await service.verify('u1', code)).toBe(false);
    expect(await service.verify('u1', 'abcde-fghij')).toBe(true);
    expect(await service.verify('u1', 'abcde-fghij')).toBe(false);
    expect(await service.verify('u1', '')).toBe(false);
  });

  it('rechaza la entrada si no puede leer la clave guardada', async () => {
    const { service } = create();
    row.secondFactorSecret = sealSecondFactorSecret(SECRET, 'otra', key);
    expect(await service.verify('u1', currentCode())).toBe(false);
  });

  it('se quita con la contraseña en el negocio y también con un código en la nube', async () => {
    const { service } = create();
    activate();
    process.env.SYNC_ROLE = 'receiver';
    const dto = { currentPassword: 'Correcta1!' };
    await expect(service.disable('u1', dto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(row.secondFactorSecret).not.toBeNull();
    await service.disable('u1', { ...dto, passcode: currentCode() });
    expect(row.secondFactorSecret).toBeNull();

    activate();
    process.env.SYNC_ROLE = 'sender';
    await expect(
      service.disable('u1', { currentPassword: 'mala' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await service.disable('u1', dto);
    expect(row).toEqual({
      secondFactorSecret: null,
      secondFactorLastStep: null,
      secondFactorRecovery: [],
    });
  });
});
