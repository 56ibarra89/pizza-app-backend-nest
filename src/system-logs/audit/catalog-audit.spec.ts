import { Prisma } from '@prisma/client';
import {
  catalogChanges,
  catalogFailure,
  catalogSummary,
  resolveCatalogTarget,
  type CatalogRecord,
} from './catalog-audit';

const money = (value: number) => new Prisma.Decimal(value);

function product(overrides: Record<string, unknown> = {}): CatalogRecord {
  return {
    entity: 'product',
    row: {
      id: 'p1',
      name: 'Hawaiana',
      description: null,
      isActive: true,
      isCombo: false,
      comboPrice: null,
      category: { label: 'Pizzas' },
      prices: [
        { size: 'grande', price: money(300) },
        { size: 'mediana', price: money(200) },
      ],
      photo: null,
      comboGroups: [],
      ...overrides,
    },
  } as unknown as CatalogRecord;
}

const update = resolveCatalogTarget('PATCH', ['products', 'p1'], { id: 'p1' });
const describeUpdate = (before: CatalogRecord, after: CatalogRecord) =>
  catalogSummary(update, catalogChanges(before, after), before, after);

describe('auditoría del catálogo', () => {
  it('muestra sólo el precio que cambió, con el anterior y el nuevo', () => {
    const before = product();
    const after = product({
      prices: [
        { size: 'grande', price: money(300) },
        { size: 'mediana', price: money(1250) },
      ],
    });
    expect(catalogChanges(before, after)).toEqual([
      {
        field: 'Precio mediana',
        before: 'C$ 200.00',
        after: 'C$ 1,250.00',
      },
    ]);
    expect(describeUpdate(before, after)).toBe(
      'Hawaiana · Precio mediana: C$ 200.00 → C$ 1,250.00',
    );
  });

  it('nombra al producto por su nombre anterior y muestra categoría y estado', () => {
    expect(
      describeUpdate(
        product(),
        product({
          name: 'Hawaiana especial',
          category: { label: 'Especiales' },
          isActive: false,
          description: 'Con piña',
        }),
      ),
    ).toBe(
      'Hawaiana · Nombre: Hawaiana → Hawaiana especial · Categoría: Pizzas → Especiales · Descripción: vacío → Con piña · Activo: Sí → No',
    );
  });

  it('registra los tamaños agregados y quitados', () => {
    expect(
      catalogChanges(
        product(),
        product({ prices: [{ size: 'único', price: money(90) }] }),
      ),
    ).toEqual([
      { field: 'Precio grande', before: 'C$ 300.00', after: null },
      { field: 'Precio mediana', before: 'C$ 200.00', after: null },
      { field: 'Precio', before: null, after: 'C$ 90.00' },
    ]);
  });

  it('distingue foto agregada, reemplazada y quitada', () => {
    const photo = (version: string) => product({ photo: { version } });
    expect(describeUpdate(product(), photo('a'))).toBe(
      'Hawaiana · Foto: Sin foto → Con foto',
    );
    expect(describeUpdate(photo('a'), photo('b'))).toBe(
      'Hawaiana · Foto: Foto anterior → Foto nueva',
    );
    expect(describeUpdate(photo('b'), product())).toBe(
      'Hawaiana · Foto: Con foto → Sin foto',
    );
  });

  it('compara las opciones del combo sin depender de su orden', () => {
    const option = (name: string, extraPrice = 0) => ({
      size: 'mediana',
      extraPrice: money(extraPrice),
      itemProduct: { name },
    });
    const combo = (options: unknown[]) =>
      product({
        isCombo: true,
        comboGroups: [{ name: 'Pizza', requiredCount: 1, options }],
      });
    const before = combo([option('Suprema'), option('Hawaiana')]);
    expect(
      catalogChanges(before, combo([option('Hawaiana'), option('Suprema')])),
    ).toEqual([]);
    expect(
      catalogChanges(
        before,
        combo([option('Hawaiana'), option('Suprema', 20)]),
      ),
    ).toEqual([
      {
        field: 'Combo: Pizza',
        before: 'Elegir 1: Hawaiana (mediana), Suprema (mediana)',
        after: 'Elegir 1: Hawaiana (mediana), Suprema (mediana) +C$ 20.00',
      },
    ]);
  });

  it('usa el importe que cobraba un combo antiguo', () => {
    expect(
      catalogChanges(
        product({ isCombo: true, comboPrice: money(655), prices: [] }),
        product({
          isCombo: true,
          prices: [{ size: 'único', price: money(700) }],
        }),
      ),
    ).toEqual([{ field: 'Precio', before: 'C$ 655.00', after: 'C$ 700.00' }]);
  });

  it('resume lo creado, lo eliminado y lo guardado sin cambios', () => {
    const created = resolveCatalogTarget('POST', ['products'], {});
    const removed = resolveCatalogTarget('DELETE', ['products', 'p1'], {
      id: 'p1',
    });
    const text =
      'Hawaiana · Categoría: Pizzas · Precio grande: C$ 300.00 · Precio mediana: C$ 200.00';
    expect(
      catalogSummary(
        created,
        catalogChanges(undefined, product()),
        undefined,
        product(),
      ),
    ).toBe(text);
    expect(catalogSummary(removed, catalogChanges(product()), product())).toBe(
      text,
    );
    expect(describeUpdate(product(), product())).toBe(
      'Hawaiana · Guardado sin cambios',
    );
    expect(catalogFailure(product(), 'Precio inválido')).toBe(
      'Hawaiana · No se guardó: Precio inválido',
    );
  });

  it('indica los productos que se eliminan con su categoría', () => {
    const target = resolveCatalogTarget(
      'DELETE',
      ['products', 'categories', 'c1'],
      { id: 'c1' },
    );
    const category = {
      entity: 'category',
      row: {
        label: 'Pizzas',
        icon: null,
        kitchen: { name: 'Horno' },
        requiresPreparation: true,
        products: [{ name: 'Hawaiana' }, { name: 'Suprema' }],
      },
    } as unknown as CatalogRecord;
    expect(catalogSummary(target, catalogChanges(category), category)).toBe(
      'Pizzas · Productos: Hawaiana, Suprema',
    );
  });

  it('reconoce extras, categorías y la foto por su ruta', () => {
    expect(
      resolveCatalogTarget('POST', ['products', 'categories', 'c1', 'extras'], {
        id: 'c1',
      }),
    ).toEqual({
      entity: 'category-extra',
      id: undefined,
      photo: false,
      removes: false,
    });
    expect(
      resolveCatalogTarget('DELETE', ['products', 'p1', 'photo'], { id: 'p1' }),
    ).toEqual({ entity: 'product', id: 'p1', photo: true, removes: false });
  });
});
