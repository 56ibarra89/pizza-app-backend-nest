import {
  buildRestrictedScript,
  buildSignatureLine,
  deriveBackupKey,
  readSignedDump,
} from './backup-integrity';

const HEADER = '--\n-- PostgreSQL database dump\n--\n\n';
const FOOTER = '\n--\n-- PostgreSQL database dump complete\n--\n\n';

describe('integridad de los respaldos', () => {
  it('sólo reconoce la firma hecha con la clave de este sistema', () => {
    const key = deriveBackupKey('a'.repeat(32));
    // Más larga que la ventana de lectura y con bytes que no son texto.
    const dump = Buffer.concat([
      Buffer.from(HEADER),
      Buffer.alloc(9000, 0xf1),
      Buffer.from(FOOTER),
    ]);
    const file = Buffer.concat([
      dump,
      Buffer.from(buildSignatureLine(dump, key)),
    ]);
    expect(readSignedDump(file, key)?.equals(dump)).toBe(true);
    expect(readSignedDump(file, deriveBackupKey('b'.repeat(32)))).toBeNull();
    expect(readSignedDump(dump, key)).toBeNull();
    file[5000] ^= 1;
    expect(readSignedDump(file, key)).toBeNull();
  });

  it.each([10, 9000])(
    'sustituye la restricción de pg_dump por una propia (%i bytes)',
    (size) => {
      const data = `INSERT INTO x VALUES ('${'ñ'.repeat(size)}');\n`;
      const script = buildRestrictedScript(
        Buffer.from(
          `${HEADER}\\restrict abc123\n${data}${FOOTER}\\unrestrict abc123\n\n`,
        ),
      ).toString();
      expect(script).toMatch(/^\\restrict [0-9a-f]{64}\n/);
      expect(script.match(/\\(un)?restrict/g)).toHaveLength(1);
      expect(script).toContain(data);
      expect(script).toContain('-- PostgreSQL database dump complete');
      // Una clave nueva cada vez: el archivo no puede traer la orden que la levanta.
      expect(buildRestrictedScript(Buffer.from(data)).toString()).not.toBe(
        buildRestrictedScript(Buffer.from(data)).toString(),
      );
    },
  );

  it('conserva las órdenes intercaladas para que psql las rechace', () => {
    const script = buildRestrictedScript(
      Buffer.from('SELECT 1;\n\\restrict abc\n\\! calc\nSELECT 2;\n'),
    ).toString();
    expect(script).toContain('SELECT 1;\n\\restrict abc\n\\! calc\nSELECT 2;');
  });
});
