import {
  buildSecondFactorUri,
  deriveSecondFactorKey,
  findSecondFactorStep,
  generateRecoveryCodes,
  generateSecondFactorSecret,
  hashRecoveryCode,
  openSecondFactorSecret,
  sealSecondFactorSecret,
  secondFactorCodeAt,
} from './second-factor';

// Clave de los ejemplos oficiales: "12345678901234567890" en Base32.
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('Código del teléfono', () => {
  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
    [20000000000, '353130'],
  ])('coincide con el ejemplo del RFC 6238 en %i s', (seconds, code) => {
    expect(secondFactorCodeAt(RFC_SECRET, Math.floor(seconds / 30))).toBe(code);
  });

  it('acepta un período de diferencia y rechaza lo demás', () => {
    const now = 1_800_000_015_000;
    const step = Math.floor(now / 30_000);
    const at = (offset: number) =>
      secondFactorCodeAt(RFC_SECRET, step + offset);
    for (const offset of [-1, 0, 1]) {
      expect(findSecondFactorStep(RFC_SECRET, at(offset), now)).toBe(
        step + offset,
      );
    }
    for (const code of [at(-2), at(2), '', '12345', 'abcdef', `${at(0)}0`]) {
      expect(findSecondFactorStep(RFC_SECRET, code, now)).toBeNull();
    }
  });

  it('genera claves distintas que la aplicación del teléfono puede leer', () => {
    const secret = generateSecondFactorSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(secret).not.toBe(generateSecondFactorSecret());
    const uri = new URL(buildSecondFactorUri(secret, 'fran'));
    expect(uri.protocol).toBe('otpauth:');
    expect(decodeURIComponent(uri.pathname)).toContain('Pizza To Go:fran');
    expect(uri.searchParams.get('secret')).toBe(secret);
    expect(uri.searchParams.get('issuer')).toBe('Pizza To Go');
  });

  it('la clave guardada sólo se abre en su cuenta, sin cambios y con el mismo PIN_PEPPER', () => {
    const key = deriveSecondFactorKey('a'.repeat(32));
    const sealed = sealSecondFactorSecret(RFC_SECRET, 'u1', key);
    expect(sealed).not.toContain(RFC_SECRET);
    expect(openSecondFactorSecret(sealed, 'u1', key)).toBe(RFC_SECRET);
    const last = sealed.endsWith('A') ? 'B' : 'A';
    for (const open of [
      () => openSecondFactorSecret(sealed, 'u2', key),
      () => openSecondFactorSecret(sealed.slice(0, -2) + last + 'A', 'u1', key),
      () => openSecondFactorSecret('otro', 'u1', key),
      () =>
        openSecondFactorSecret(
          sealed,
          'u1',
          deriveSecondFactorKey('b'.repeat(32)),
        ),
    ]) {
      expect(open).toThrow();
    }
  });

  it('los códigos de recuperación admiten minúsculas y espacios', () => {
    const key = deriveSecondFactorKey('a'.repeat(32));
    const codes = generateRecoveryCodes();
    expect(new Set(codes).size).toBe(8);
    for (const code of codes) expect(code).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
    const typed = codes[0].toLowerCase().replace('-', ' ');
    expect(hashRecoveryCode(typed, key)).toBe(hashRecoveryCode(codes[0], key));
    expect(hashRecoveryCode(codes[1], key)).not.toBe(
      hashRecoveryCode(codes[0], key),
    );
  });
});
