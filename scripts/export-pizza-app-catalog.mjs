import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";
import { validateTargetApiUrl } from "./create-production-account.mjs";

const normalize = (value) =>
  String(value ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .trim()
    .toLowerCase();

export function buildExportedCatalogSnapshot({
  kitchens,
  categories,
  packagingConfig,
  defaultKitchenName = "Cocina 1",
}) {
  const kitchenById = new Map(
    (kitchens ?? []).map((k) => [k.id, k.name]),
  );
  const activeKitchens = (kitchens ?? [])
    .filter((k) => k.isActive !== false)
    .map((k) => ({ name: k.name, description: k.description ?? undefined }));

  const exportedCategories = [];
  const exportedCombos = [];
  const allProductsByName = new Map();

  for (const category of categories ?? []) {
    const kitchenName = category.kitchenId
      ? kitchenById.get(category.kitchenId) ?? null
      : null;
    const regularProducts = [];
    for (const item of category.items ?? []) {
      const normalizedPrices = (item.prices ?? []).map((p) => ({
        size: p.size,
        price: Number(p.price),
      }));
      allProductsByName.set(normalize(item.name), {
        name: item.name,
        isActive: item.isActive !== false,
        isCombo: Boolean(item.isCombo),
        prices: normalizedPrices,
      });

      if (item.isCombo) {
        exportedCombos.push({
          name: item.name,
          categoryName: category.label,
          description: item.description ?? undefined,
          isActive: item.isActive !== false,
          hasMultipleSizes: Boolean(item.hasMultipleSizes),
          comboPrice:
            item.comboPrice !== undefined && item.comboPrice !== null
              ? Number(item.comboPrice)
              : undefined,
          prices: normalizedPrices,
          comboGroups: (item.comboGroups ?? []).map((group) => ({
            name: group.name,
            requiredCount: Number(group.requiredCount ?? 1),
            options: (group.options ?? []).map((opt) => ({
              productName: opt.itemProductName ?? opt.productName ?? "",
              ...(opt.size ? { size: opt.size } : {}),
              extraPrice: Number(opt.extraPrice ?? 0),
            })),
          })),
        });
      } else {
        regularProducts.push({
          name: item.name,
          ...(item.description ? { description: item.description } : {}),
          isActive: item.isActive !== false,
          hasMultipleSizes: Boolean(item.hasMultipleSizes),
          prices: normalizedPrices,
        });
      }
    }

    const extras = (category.extras ?? []).map((extra, idx) => ({
      name: extra.name,
      isActive: extra.isActive !== false,
      sortOrder: typeof extra.sortOrder === "number" ? extra.sortOrder : idx,
      prices: (extra.prices ?? []).map((p) => ({
        size: p.size,
        price: Number(p.price),
      })),
    }));

    exportedCategories.push({
      name: category.label,
      ...(category.icon ? { icon: category.icon } : {}),
      kitchenName,
      requiresPreparation: category.requiresPreparation !== false,
      products: regularProducts,
      extras,
    });
  }

  const rawSizes = Array.isArray(packagingConfig?.sizes)
    ? packagingConfig.sizes
    : [];
  const packaging = rawSizes.map((entry) =>
    typeof entry === "string"
      ? { name: entry, price: 0 }
      : { name: String(entry.name), price: Number(entry.price ?? 0) },
  );

  return {
    formatVersion: 1,
    exportedAt: new Date().toISOString(),
    kitchen:
      activeKitchens.find((k) => normalize(k.name) === normalize(defaultKitchenName))
        ?.name ??
      activeKitchens[0]?.name ??
      defaultKitchenName,
    kitchens: activeKitchens,
    categories: exportedCategories,
    combos: exportedCombos,
    packaging,
    pending: [],
  };
}

export function verifyExportedCatalog(snapshot) {
  const warnings = [];
  const errors = [];

  const regularProductCount = snapshot.categories.reduce(
    (sum, cat) => sum + (cat.products?.length ?? 0),
    0,
  );
  const comboCount = snapshot.combos?.length ?? 0;
  const totalProductCount = regularProductCount + comboCount;
  const categoryCount = snapshot.categories?.length ?? 0;
  const extraCount = snapshot.categories.reduce(
    (sum, cat) => sum + (cat.extras?.length ?? 0),
    0,
  );
  const packagingCount = snapshot.packaging?.length ?? 0;

  const productMap = new Map();
  for (const cat of snapshot.categories ?? []) {
    if (cat.requiresPreparation !== false && !cat.kitchenName) {
      warnings.push(
        `La categoría "${cat.name}" requiere preparación pero no tiene cocina asignada.`,
      );
    }
    for (const prod of cat.products ?? []) {
      if (!prod.prices?.length) {
        errors.push(`El producto "${prod.name}" no tiene precios configurados.`);
      }
      productMap.set(normalize(prod.name), prod);
    }
    for (const extra of cat.extras ?? []) {
      if (!extra.prices?.length) {
        errors.push(
          `El extra "${extra.name}" (${cat.name}) no tiene precios configurados.`,
        );
      }
    }
  }

  for (const combo of snapshot.combos ?? []) {
    if (!combo.prices?.length && combo.comboPrice === undefined) {
      errors.push(`El combo "${combo.name}" no tiene precio configurado.`);
    }
    if (!combo.comboGroups?.length) {
      warnings.push(`El combo "${combo.name}" no tiene grupos de componentes (comboGroups).`);
    }
    for (const group of combo.comboGroups ?? []) {
      if (!group.options?.length) {
        errors.push(
          `El combo "${combo.name}" tiene el grupo "${group.name}" sin opciones activas.`,
        );
      }
      for (const opt of group.options ?? []) {
        const target = productMap.get(normalize(opt.productName));
        if (!target) {
          errors.push(
            `El combo "${combo.name}" referencia el componente inexistente "${opt.productName}".`,
          );
          continue;
        }
        if (target.isActive === false) {
          errors.push(
            `El combo "${combo.name}" referencia el componente inactivo "${opt.productName}".`,
          );
        }
        if (
          opt.size &&
          !target.prices?.some((p) => normalize(p.size) === normalize(opt.size))
        ) {
          errors.push(
            `El combo "${combo.name}" exige tamaño "${opt.size}" en "${opt.productName}", pero ese tamaño no existe.`,
          );
        }
      }
    }
  }

  return {
    counts: {
      categories: categoryCount,
      regularProducts: regularProductCount,
      combos: comboCount,
      totalProducts: totalProductCount,
      extras: extraCount,
      packaging: packagingCount,
      kitchens: snapshot.kitchens?.length ?? 0,
    },
    warnings,
    errors,
    valid: errors.length === 0,
  };
}

async function loadFromDatabase() {
  const prisma = new PrismaClient();
  try {
    const [kitchens, rawCategories, packagingRecord] = await Promise.all([
      prisma.kitchen.findMany({ orderBy: { name: "asc" } }),
      prisma.category.findMany({
        where: { deletedAt: null },
        orderBy: { label: "asc" },
        include: {
          extras: {
            orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
            include: { prices: { orderBy: { size: "asc" } } },
          },
          products: {
            where: { deletedAt: null },
            orderBy: { name: "asc" },
            include: {
              prices: { orderBy: { size: "asc" } },
              comboGroups: {
                include: {
                  options: {
                    where: { itemProduct: { deletedAt: null, isActive: true } },
                    include: {
                      itemProduct: { select: { id: true, name: true } },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      prisma.appConfig.findUnique({ where: { id: "packaging_sizes" } }),
    ]);

    const categories = rawCategories.map((c) => ({
      id: c.id,
      label: c.label,
      icon: c.icon ?? undefined,
      kitchenId: c.kitchenId ?? undefined,
      requiresPreparation: c.requiresPreparation,
      extras: c.extras.map((e) => ({
        name: e.name,
        isActive: e.isActive,
        sortOrder: e.sortOrder,
        prices: e.prices.map((p) => ({ size: p.size, price: Number(p.price) })),
      })),
      items: c.products.map((p) => ({
        name: p.name,
        description: p.description ?? undefined,
        isActive: p.isActive,
        hasMultipleSizes: p.hasMultipleSizes,
        isCombo: p.isCombo,
        comboPrice: p.comboPrice !== null ? Number(p.comboPrice) : undefined,
        prices: p.prices.map((pr) => ({
          size: pr.size,
          price: Number(pr.price),
        })),
        comboGroups: p.comboGroups.map((g) => ({
          name: g.name,
          requiredCount: g.requiredCount,
          options: g.options.map((o) => ({
            itemProductName: o.itemProduct.name,
            size: o.size ?? undefined,
            extraPrice: Number(o.extraPrice),
          })),
        })),
      })),
    }));

    return {
      kitchens,
      categories,
      packagingConfig: packagingRecord?.data ?? {},
    };
  } finally {
    await prisma.$disconnect();
  }
}

async function loadFromApi(rawUrl, { allowLan, username }) {
  const baseUrl = validateTargetApiUrl(rawUrl, { allowLan });
  let token = process.env.POS_CATALOG_TOKEN?.trim();

  async function request(method, route, data) {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        Accept: "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data ? { "Content-Type": "application/json" } : {}),
      },
      body: data ? JSON.stringify(data) : undefined,
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(
        `${method} ${route}: HTTP ${response.status}${result?.message ? ` — ${result.message}` : ""}`,
      );
    }
    return result;
  }

  if (!token) {
    if (!username || process.stdin.isTTY) {
      throw new Error(
        "Usa POS_CATALOG_TOKEN o pasa --user <usuario> con la contraseña por entrada estándar.",
      );
    }
    const password = (await text(process.stdin)).replace(/\r?\n$/, "");
    if (!password) {
      throw new Error("No se recibió la contraseña por entrada estándar.");
    }
    token = (
      await request("POST", "/auth/login", { identifier: username, password })
    )?.access_token;
    if (!token) {
      throw new Error("El servidor no devolvió una sesión válida.");
    }
  }

  const [kitchens, categories, packagingEnvelope] = await Promise.all([
    request("GET", "/kitchens"),
    request(
      "GET",
      "/products/categories?includeMetrics=false&includeProductExtras=false",
    ),
    request("GET", "/config/packaging_sizes"),
  ]);

  return {
    kitchens,
    categories,
    packagingConfig: packagingEnvelope?.data ?? {},
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help")) {
    console.log(
      "Uso:\n" +
        "  node scripts/export-pizza-app-catalog.mjs --from-db [--out <ruta.json>]\n" +
        "  node scripts/export-pizza-app-catalog.mjs <API_URL> [--allow-lan] [--user <usuario>] [--out <ruta.json>]",
    );
    return;
  }

  const fromDb = args.includes("--from-db");
  const allowLan = args.includes("--allow-lan");
  const outIdx = args.indexOf("--out");
  const outPath =
    outIdx !== -1 && args[outIdx + 1]
      ? path.resolve(args[outIdx + 1])
      : path.resolve("scripts/catalogs/pizza-app-exported.json");
  const userIdx = args.indexOf("--user");
  const username = userIdx !== -1 ? args[userIdx + 1] : undefined;

  const sourceData = fromDb
    ? await loadFromDatabase()
    : await loadFromApi(args[0], { allowLan, username });

  const snapshot = buildExportedCatalogSnapshot(sourceData);
  const verification = verifyExportedCatalog(snapshot);

  console.log("=== Verificación de exportación de catálogo ===");
  console.log(
    `Categorías: ${verification.counts.categories} | Productos totales: ${verification.counts.totalProducts} (${verification.counts.regularProducts} regulares + ${verification.counts.combos} combos) | Extras: ${verification.counts.extras} | Empaques: ${verification.counts.packaging} | Cocinas: ${verification.counts.kitchens}`,
  );
  console.log(
    "Referencia documentada de pizza_app: 10 categorías, 50 productos (incluidos 8 combos), 24 extras, precios de empaque y Cocina 1.",
  );

  for (const warning of verification.warnings) {
    console.warn(`Advertencia: ${warning}`);
  }
  for (const err of verification.errors) {
    console.error(`Error de integridad: ${err}`);
  }
  if (!verification.valid) {
    throw new Error(
      "El catálogo exportado presenta errores de integridad. Corrígelos antes de importar en producción.",
    );
  }

  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  console.log(`Catálogo exportado y verificado en: ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
