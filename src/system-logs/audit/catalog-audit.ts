import { Prisma } from '@prisma/client';

/** Un campo del catálogo antes y después del cambio, listo para mostrarse. */
export type CatalogAuditChange = {
  field: string;
  before: string | null;
  after: string | null;
};

export type CatalogEntity = 'product' | 'category' | 'category-extra';

export interface CatalogTarget {
  entity: CatalogEntity;
  /** Ausente al crear: se conoce al responder. */
  id?: string;
  photo: boolean;
  removes: boolean;
}

const PRICES = { orderBy: { size: 'asc' as const } };

export const PRODUCT_AUDIT_INCLUDE = {
  category: { select: { label: true } },
  prices: PRICES,
  // Sin los bytes de la imagen.
  photo: {
    select: { version: true, byteSize: true, width: true, height: true },
  },
  comboGroups: {
    orderBy: { createdAt: 'asc' as const },
    include: {
      options: { include: { itemProduct: { select: { name: true } } } },
    },
  },
} satisfies Prisma.ProductInclude;

export const CATEGORY_AUDIT_INCLUDE = {
  kitchen: { select: { name: true } },
  // Eliminar una categoría también elimina sus productos.
  products: {
    where: { deletedAt: null },
    orderBy: { name: 'asc' as const },
    select: { name: true },
  },
} satisfies Prisma.CategoryInclude;

export const EXTRA_AUDIT_INCLUDE = {
  category: { select: { label: true } },
  prices: PRICES,
} satisfies Prisma.CategoryExtraInclude;

type ProductRow = Prisma.ProductGetPayload<{
  include: typeof PRODUCT_AUDIT_INCLUDE;
}>;
type CategoryRow = Prisma.CategoryGetPayload<{
  include: typeof CATEGORY_AUDIT_INCLUDE;
}>;
type ExtraRow = Prisma.CategoryExtraGetPayload<{
  include: typeof EXTRA_AUDIT_INCLUDE;
}>;

export type CatalogRecord =
  | { entity: 'product'; row: ProductRow }
  | { entity: 'category'; row: CategoryRow }
  | { entity: 'category-extra'; row: ExtraRow };

export function resolveCatalogTarget(
  method: string,
  segments: string[],
  params: Record<string, unknown>,
): CatalogTarget {
  const text = (value: unknown) =>
    typeof value === 'string' ? value : undefined;
  const photo = segments.includes('photo');
  const removes = method === 'DELETE' && !photo;
  if (segments.includes('extras')) {
    return {
      entity: 'category-extra',
      id: text(params.extraId),
      photo,
      removes,
    };
  }
  return {
    entity: segments.includes('categories') ? 'category' : 'product',
    id: text(params.id),
    photo,
    removes,
  };
}

const money = (value: unknown) =>
  `C$ ${Number(value).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const yesNo = (value: boolean) => (value ? 'Sí' : 'No');

function priceFields(
  prices: Array<{ size: string; price: unknown }>,
): Array<[string, string]> {
  return prices.map(({ size, price }) => [
    size === 'único' ? 'Precio' : `Precio ${size}`,
    money(price),
  ]);
}

function comboGroupText(group: ProductRow['comboGroups'][number]): string {
  const options = group.options
    .map((option) => {
      const size = option.size ? ` (${option.size})` : '';
      const extra = Number(option.extraPrice)
        ? ` +${money(option.extraPrice)}`
        : '';
      return `${option.itemProduct.name}${size}${extra}`;
    })
    .sort((a, b) => a.localeCompare(b, 'es'));
  return `Elegir ${group.requiredCount}: ${options.join(', ')}`;
}

/** Los campos que entiende el negocio, con su valor en texto. */
function fieldsOf(record: CatalogRecord): Map<string, string | null> {
  const fields: Array<[string, string | null | undefined]> = [];
  if (record.entity === 'product') {
    const { row } = record;
    // Los combos antiguos cobran `comboPrice` hasta su próxima edición.
    const prices =
      row.isCombo && row.comboPrice !== null
        ? [{ size: row.prices[0]?.size ?? 'único', price: row.comboPrice }]
        : row.prices;
    fields.push(
      ['Nombre', row.name],
      ['Categoría', row.category.label],
      ...priceFields(prices),
      ['Descripción', row.description],
      ['Activo', yesNo(row.isActive)],
      ['Es combo', yesNo(row.isCombo)],
      ...row.comboGroups.map((group): [string, string] => [
        `Combo: ${group.name}`,
        comboGroupText(group),
      ]),
    );
  } else if (record.entity === 'category') {
    const { row } = record;
    fields.push(
      ['Nombre', row.label],
      ['Cocina', row.kitchen?.name],
      ['Requiere preparación', yesNo(row.requiresPreparation)],
      ['Icono', row.icon],
      ['Productos', row.products.map(({ name }) => name).join(', ')],
    );
  } else {
    const { row } = record;
    fields.push(
      ['Nombre', row.name],
      ['Categoría', row.category.label],
      ...priceFields(row.prices),
      ['Activo', yesNo(row.isActive)],
      ['Orden', String(row.sortOrder)],
    );
  }

  const result = new Map<string, string | null>();
  for (const [field, value] of fields) {
    // Dos grupos de un combo pueden llamarse igual.
    const previous = result.get(field);
    result.set(field, previous ? `${previous} | ${value}` : value || null);
  }
  return result;
}

function photoChange(
  before?: CatalogRecord,
  after?: CatalogRecord,
): CatalogAuditChange[] {
  const version = (record?: CatalogRecord) =>
    record?.entity === 'product' ? record.row.photo?.version : undefined;
  const previous = version(before);
  const current = version(after);
  if (previous === current) return [];
  return [
    {
      field: 'Foto',
      before: previous ? (current ? 'Foto anterior' : 'Con foto') : 'Sin foto',
      after: current ? (previous ? 'Foto nueva' : 'Con foto') : 'Sin foto',
    },
  ];
}

export function catalogChanges(
  before?: CatalogRecord,
  after?: CatalogRecord,
): CatalogAuditChange[] {
  const previous = before && fieldsOf(before);
  const current = after && fieldsOf(after);
  const changes = [
    ...new Set([...(previous?.keys() ?? []), ...(current?.keys() ?? [])]),
  ]
    .map((field) => ({
      field,
      before: previous?.get(field) ?? null,
      after: current?.get(field) ?? null,
    }))
    .filter((change) => change.before !== change.after);
  return [...changes, ...photoChange(before, after)];
}

function recordName({ entity, row }: CatalogRecord): string {
  if (entity === 'category') return row.label;
  return entity === 'product'
    ? row.name
    : `${row.name} (${row.category.label})`;
}

export function catalogFailure(record: CatalogRecord, reason: string): string {
  return `${recordName(record)} · No se guardó: ${reason.slice(0, 300)}`;
}

/** Una línea para la bitácora: `Hawaiana · Precio mediana: C$ 200.00 → C$ 250.00`. */
export function catalogSummary(
  target: CatalogTarget,
  changes: CatalogAuditChange[],
  before?: CatalogRecord,
  after?: CatalogRecord,
): string | undefined {
  const record = before ?? after;
  if (!record) return undefined;
  const name = recordName(record);
  if (!before || target.removes) {
    const shown = changes.filter(
      ({ field }) =>
        field.startsWith('Precio') ||
        field === 'Productos' ||
        (field === 'Categoría' && record.entity === 'product'),
    );
    return [
      name,
      ...shown.map((c) => `${c.field}: ${c.after ?? c.before ?? ''}`),
    ].join(' · ');
  }
  if (!changes.length) return `${name} · Guardado sin cambios`;
  return [
    name,
    ...changes.map(
      (c) => `${c.field}: ${c.before ?? 'vacío'} → ${c.after ?? 'vacío'}`,
    ),
  ].join(' · ');
}
