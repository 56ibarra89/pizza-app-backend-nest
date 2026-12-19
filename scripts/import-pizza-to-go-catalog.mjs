import { readFile } from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateTargetApiUrl } from "./create-production-account.mjs";

export const normalize = (value) =>
  String(value ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .trim()
    .toLowerCase();

export function toPriceArray(value) {
  if (Array.isArray(value)) {
    return value.map(({ size, price }) => ({
      size: String(size),
      price: Number(price),
    }));
  }
  return Object.entries(typeof value === "number" ? { único: value } : value).map(
    ([size, price]) => ({ size, price: Number(price) }),
  );
}

export function comparablePrices(values) {
  return JSON.stringify(
    (values ?? [])
      .map(({ size, price }) => [normalize(size), Number(price)])
      .sort((a, b) => a[0].localeCompare(b[0])),
  );
}

export function comparableComboGroups(groups, productIdToName = new Map()) {
  const normalizedGroups = (groups ?? [])
    .map((group) => ({
      name: normalize(group.name),
      requiredCount: Number(group.requiredCount ?? 1),
      options: (group.options ?? [])
        .map((opt) => {
          const resolvedName =
            opt.productName ??
            opt.itemProductName ??
            productIdToName.get(opt.itemProductId) ??
            opt.itemProductId ??
            "";
          return [
            normalize(resolvedName),
            normalize(opt.size ?? ""),
            Number(opt.extraPrice ?? 0),
          ];
        })
        .sort((a, b) => `${a[0]}:${a[1]}`.localeCompare(`${b[0]}:${b[1]}`)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return JSON.stringify(normalizedGroups);
}

function buildCompactDiriambaComboGroups(pizza, size) {
  const large = size === "grande";
  const groups = [
    ["Pizza", pizza, size],
    ["Alitas", "Alitas de Pollo", large ? "12 piezas" : "6 piezas"],
    ["Papas", "Papas Fritas", "único"],
    ["Bebida", large ? "Coca Cola 2 L" : "Coca Cola 1 L", "único"],
  ];
  return groups.map(([groupName, productName, itemSize]) => ({
    name: groupName,
    requiredCount: 1,
    options: [{ productName, size: itemSize, extraPrice: 0 }],
  }));
}

/**
 * Normaliza tanto el formato compacto (pizza-to-go-diriamba.json) como el
 * formato exportado completo (export-pizza-app-catalog.mjs).
 */
export function normalizeCatalogSpec(rawCatalog) {
  const defaultKitchen = rawCatalog.kitchen ?? "Cocina 1";
  const kitchens = Array.isArray(rawCatalog.kitchens) && rawCatalog.kitchens.length > 0
    ? rawCatalog.kitchens.map((k) =>
        typeof k === "string" ? { name: k } : { name: k.name, description: k.description },
      )
    : [{ name: defaultKitchen }];

  const categories = (rawCatalog.categories ?? []).map((entry) => {
    const requiresPreparation =
      typeof entry.requiresPreparation === "boolean"
        ? entry.requiresPreparation
        : true;
    const kitchenName =
      entry.kitchenName !== undefined
        ? entry.kitchenName
        : requiresPreparation
          ? defaultKitchen
          : null;

    const products = (entry.products ?? []).map((row) => {
      if (Array.isArray(row)) {
        const [name, value, description] = row;
        const parsedPrices = toPriceArray(value);
        return {
          name,
          description: description ?? undefined,
          isActive: true,
          hasMultipleSizes: typeof value !== "number",
          prices: parsedPrices,
        };
      }
      const parsedPrices = toPriceArray(row.prices);
      return {
        name: row.name,
        description: row.description ?? undefined,
        isActive: row.isActive !== false,
        hasMultipleSizes:
          typeof row.hasMultipleSizes === "boolean"
            ? row.hasMultipleSizes
            : parsedPrices.length > 1,
        prices: parsedPrices,
      };
    });

    const extras = (entry.extras ?? []).map((row, index) => {
      if (Array.isArray(row)) {
        const [name, value] = row;
        return {
          name,
          isActive: true,
          sortOrder: index,
          prices: toPriceArray(value),
        };
      }
      return {
        name: row.name,
        isActive: row.isActive !== false,
        sortOrder: typeof row.sortOrder === "number" ? row.sortOrder : index,
        prices: toPriceArray(row.prices),
      };
    });

    return {
      name: entry.name,
      aliases: entry.aliases ?? [],
      icon: entry.icon ?? undefined,
      kitchenName,
      requiresPreparation,
      products,
      extras,
    };
  });

  const combos = (rawCatalog.combos ?? []).map((row) => {
    if (Array.isArray(row)) {
      const [name, value, pizza, size] = row;
      return {
        name,
        categoryName: "Combos",
        description:
          "Incluye pizza, alitas, papas fritas y bebida. Empaque por separado.",
        isActive: true,
        hasMultipleSizes: false,
        prices: toPriceArray(value),
        comboGroups: buildCompactDiriambaComboGroups(pizza, size),
      };
    }
    return {
      name: row.name,
      categoryName: row.categoryName ?? "Combos",
      description: row.description ?? undefined,
      isActive: row.isActive !== false,
      hasMultipleSizes: Boolean(row.hasMultipleSizes),
      comboPrice: row.comboPrice,
      prices: toPriceArray(row.prices ?? row.comboPrice ?? 0),
      comboGroups: (row.comboGroups ?? []).map((group) => ({
        name: group.name,
        requiredCount: Number(group.requiredCount ?? 1),
        options: (group.options ?? []).map((opt) => ({
          productName: opt.productName ?? opt.itemProductName,
          ...(opt.size ? { size: opt.size } : {}),
          extraPrice: Number(opt.extraPrice ?? 0),
        })),
      })),
    };
  });

  const packaging = (rawCatalog.packaging ?? []).map((entry) => ({
    name: String(entry.name),
    price: Number(entry.price ?? 0),
  }));

  return {
    defaultKitchen,
    kitchens,
    categories,
    combos,
    packaging,
    pending: rawCatalog.pending ?? [],
  };
}

function matchOne(items, candidates, key, context) {
  const names = new Set(candidates.filter(Boolean).map(normalize));
  const matches = items.filter((item) => names.has(normalize(item[key])));
  if (matches.length > 1) {
    throw new Error(
      `Hay varios registros para "${candidates[0]}" en ${context}. Revísalos antes de aplicar.`,
    );
  }
  return matches[0] ?? null;
}

export function buildCatalogImportPlan(rawCatalog, remoteState) {
  const spec = normalizeCatalogSpec(rawCatalog);
  const remoteKitchens = remoteState.kitchens ?? [];
  const remoteCategories = remoteState.categories ?? [];
  const remotePackaging = remoteState.packaging ?? [];

  const remoteProductIdToName = new Map();
  for (const cat of remoteCategories) {
    for (const item of cat.items ?? []) {
      if (item.id && item.name) {
        remoteProductIdToName.set(item.id, item.name);
      }
    }
  }

  const kitchenPlans = spec.kitchens.map((k) => {
    const existing = matchOne(remoteKitchens, [k.name], "name", "cocinas");
    return {
      spec: k,
      existing,
      action: !existing ? "create" : existing.isActive === false ? "activate" : "reuse",
    };
  });
  const kitchenPlanByName = new Map(
    kitchenPlans.map((kp) => [normalize(kp.spec.name), kp]),
  );

  const differences = [];
  const matchedRemoteCategoryIds = new Set();

  const categoryPlans = spec.categories.map((catSpec) => {
    const existing = matchOne(
      remoteCategories,
      [catSpec.name, ...catSpec.aliases],
      "label",
      "categorías",
    );
    if (existing?.id) matchedRemoteCategoryIds.add(existing.id);

    const expectedKitchenPlan = catSpec.kitchenName
      ? kitchenPlanByName.get(normalize(catSpec.kitchenName))
      : null;
    const expectedKitchenId = expectedKitchenPlan?.existing?.id ?? null;

    const needsKitchenUpdate = Boolean(
      existing &&
        ((catSpec.kitchenName &&
          (!expectedKitchenId || existing.kitchenId !== expectedKitchenId)) ||
          (!catSpec.kitchenName && existing.kitchenId) ||
          Boolean(existing.requiresPreparation) !== catSpec.requiresPreparation),
    );

    if (existing && needsKitchenUpdate) {
      differences.push({
        type: "category-assignment",
        category: catSpec.name,
        detail: `Asignación actual (kitchenId=${existing.kitchenId ?? "ninguna"}, requiresPreparation=${existing.requiresPreparation}) se ajustará a (${catSpec.kitchenName ?? "ninguna"}, requiresPreparation=${catSpec.requiresPreparation}).`,
      });
    }

    const remoteItems = existing?.items ?? [];
    const remoteExtras = existing?.extras ?? [];
    const matchedProductIds = new Set();
    const matchedExtraIds = new Set();

    const products = catSpec.products.map((prodSpec) => {
      const existingProd = matchOne(
        remoteItems,
        [prodSpec.name],
        "name",
        catSpec.name,
      );
      if (existingProd?.id) matchedProductIds.add(existingProd.id);

      if (existingProd) {
        const priceDiff =
          comparablePrices(existingProd.prices) !==
          comparablePrices(prodSpec.prices);
        const activeDiff =
          Boolean(existingProd.isActive) !== Boolean(prodSpec.isActive);
        if (priceDiff || activeDiff) {
          differences.push({
            type: "product-diff",
            category: catSpec.name,
            name: prodSpec.name,
            detail: [
              priceDiff ? "precios distintos" : null,
              activeDiff
                ? `estado isActive=${existingProd.isActive} vs esperado ${prodSpec.isActive}`
                : null,
            ]
              .filter(Boolean)
              .join("; "),
          });
        }
      }
      return { spec: prodSpec, existing: existingProd };
    });

    const combosForCategory = spec.combos.filter(
      (c) => normalize(c.categoryName) === normalize(catSpec.name),
    );
    const combos = combosForCategory.map((comboSpec) => {
      const existingCombo = matchOne(
        remoteItems,
        [comboSpec.name],
        "name",
        catSpec.name,
      );
      if (existingCombo?.id) matchedProductIds.add(existingCombo.id);

      if (existingCombo) {
        const priceDiff =
          comparablePrices(existingCombo.prices) !==
          comparablePrices(comboSpec.prices);
        const activeDiff =
          Boolean(existingCombo.isActive) !== Boolean(comboSpec.isActive);
        const groupDiff =
          comparableComboGroups(
            existingCombo.comboGroups,
            remoteProductIdToName,
          ) !== comparableComboGroups(comboSpec.comboGroups);
        if (priceDiff || activeDiff || groupDiff) {
          differences.push({
            type: "combo-diff",
            category: catSpec.name,
            name: comboSpec.name,
            detail: [
              priceDiff ? "precio distinto" : null,
              activeDiff
                ? `estado isActive=${existingCombo.isActive} vs esperado ${comboSpec.isActive}`
                : null,
              groupDiff ? "componentes comboGroups distintos" : null,
            ]
              .filter(Boolean)
              .join("; "),
          });
        }
      }
      return { spec: comboSpec, existing: existingCombo };
    });

    const extras = catSpec.extras.map((extraSpec) => {
      const existingExtra = matchOne(
        remoteExtras,
        [extraSpec.name],
        "name",
        `extras de ${catSpec.name}`,
      );
      if (existingExtra?.id) matchedExtraIds.add(existingExtra.id);

      if (existingExtra) {
        const priceDiff =
          comparablePrices(existingExtra.prices) !==
          comparablePrices(extraSpec.prices);
        const activeDiff =
          existingExtra.isActive !== undefined &&
          Boolean(existingExtra.isActive) !== Boolean(extraSpec.isActive);
        if (priceDiff || activeDiff) {
          differences.push({
            type: "extra-diff",
            category: catSpec.name,
            name: extraSpec.name,
            detail: [
              priceDiff ? "precios distintos" : null,
              activeDiff
                ? `estado isActive=${existingExtra.isActive} vs esperado ${extraSpec.isActive}`
                : null,
            ]
              .filter(Boolean)
              .join("; "),
          });
        }
      }
      return { spec: extraSpec, existing: existingExtra };
    });

    for (const remoteItem of remoteItems) {
      if (remoteItem.id && !matchedProductIds.has(remoteItem.id)) {
        differences.push({
          type: "unexpected-product",
          category: catSpec.name,
          name: remoteItem.name,
          detail: "Existe en destino pero no está en el archivo de catálogo.",
        });
      }
    }
    for (const remoteExtra of remoteExtras) {
      if (remoteExtra.id && !matchedExtraIds.has(remoteExtra.id)) {
        differences.push({
          type: "unexpected-extra",
          category: catSpec.name,
          name: remoteExtra.name,
          detail: "Extra existe en destino pero no está en el archivo de catálogo.",
        });
      }
    }

    return {
      spec: catSpec,
      existing,
      needsKitchenUpdate,
      products,
      combos,
      extras,
    };
  });

  for (const remoteCat of remoteCategories) {
    if (remoteCat.id && !matchedRemoteCategoryIds.has(remoteCat.id)) {
      differences.push({
        type: "unexpected-category",
        category: remoteCat.label,
        detail: "Categoría existe en destino pero no está en el archivo de catálogo.",
      });
    }
  }

  const normalizedRemotePackaging = remotePackaging.map((entry) =>
    typeof entry === "string"
      ? { name: entry, price: 0 }
      : { name: String(entry.name), price: Number(entry.price ?? 0) },
  );
  const newPackaging = [];
  for (const pkgSpec of spec.packaging) {
    const existingPkg = normalizedRemotePackaging.find(
      (entry) => normalize(entry.name) === normalize(pkgSpec.name),
    );
    if (!existingPkg) {
      newPackaging.push(pkgSpec);
    } else if (Number(existingPkg.price) !== Number(pkgSpec.price)) {
      differences.push({
        type: "packaging-diff",
        name: pkgSpec.name,
        detail: `Precio en destino=${existingPkg.price} vs catálogo=${pkgSpec.price}.`,
      });
    }
  }

  const summary = {
    categoriesTotal: categoryPlans.length,
    categoriesNew: categoryPlans.filter((p) => !p.existing).length,
    regularProductsTotal: categoryPlans.reduce(
      (s, p) => s + p.products.length,
      0,
    ),
    regularProductsNew: categoryPlans.reduce(
      (s, p) => s + p.products.filter((x) => !x.existing).length,
      0,
    ),
    combosTotal: categoryPlans.reduce((s, p) => s + p.combos.length, 0),
    combosNew: categoryPlans.reduce(
      (s, p) => s + p.combos.filter((x) => !x.existing).length,
      0,
    ),
    extrasTotal: categoryPlans.reduce((s, p) => s + p.extras.length, 0),
    extrasNew: categoryPlans.reduce(
      (s, p) => s + p.extras.filter((x) => !x.existing).length,
      0,
    ),
    packagingTotal: spec.packaging.length,
    packagingNew: newPackaging.length,
    differencesCount: differences.length,
  };

  return {
    spec,
    kitchenPlans,
    categoryPlans,
    newPackaging,
    differences,
    summary,
  };
}

async function main() {
  const [rawUrl, ...args] = process.argv.slice(2);
  if (!rawUrl || rawUrl === "--help" || rawUrl === "-h" || args.includes("--help")) {
    console.log(
      "Uso: node scripts/import-pizza-to-go-catalog.mjs <API> [--catalog <archivo.json>] [--allow-lan] [--user <usuario>] [--apply]",
    );
    console.log("Sin --apply se consulta el destino y se muestra la verificación previa y el reporte de diferencias.");
    console.log("Usa POS_CATALOG_TOKEN o pasa la contraseña por entrada estándar con --user.");
    return;
  }

  const apply = args.includes("--apply");
  const allowLan = args.includes("--allow-lan");
  const userFlag = args.indexOf("--user");
  const username = userFlag === -1 ? undefined : args[userFlag + 1];
  const catalogFlag = args.indexOf("--catalog");
  const defaultCatalogPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "catalogs",
    "pizza-to-go-diriamba.json",
  );
  const catalogPath =
    catalogFlag !== -1 && args[catalogFlag + 1]
      ? path.resolve(args[catalogFlag + 1])
      : defaultCatalogPath;

  const rawCatalog = JSON.parse(await readFile(catalogPath, "utf8"));
  const baseUrl = validateTargetApiUrl(rawUrl, { allowLan });
  let token = process.env.POS_CATALOG_TOKEN?.trim();

  async function request(method, route, data) {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${baseUrl}${route}`, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: {
          Accept: "application/json",
          ...(token && { Authorization: `Bearer ${token}` }),
          ...(data && { "Content-Type": "application/json" }),
        },
        body: data && JSON.stringify(data),
      });
      if (response.status === 429 && attempt === 0 && route !== "/auth/login") {
        await response.body?.cancel();
        await delay(61_000);
        continue;
      }
      const result = await response.json().catch(() => null);
      if (!response.ok) {
        const detail =
          route === "/auth/login"
            ? "Comprueba la cuenta de administrador."
            : result?.message;
        throw new Error(
          `${method} ${route}: HTTP ${response.status}${detail ? ` — ${detail}` : ""}`,
        );
      }
      return result;
    }
  }

  if (!token) {
    if (!username || process.stdin.isTTY) {
      throw new Error("Falta una sesión de administrador.");
    }
    const password = (await text(process.stdin)).replace(/\r?\n$/, "");
    if (!password) {
      throw new Error("No se recibió la contraseña por entrada estándar.");
    }
    token = (
      await request("POST", "/auth/login", { identifier: username, password })
    )?.access_token;
    if (!token) {
      throw new Error("El servidor no devolvió una sesión de administrador.");
    }
  }

  const kitchens = await request("GET", "/kitchens");
  const categories = await request(
    "GET",
    "/products/categories?includeMetrics=false&includeProductExtras=false",
  );
  const packagingConfig =
    (await request("GET", "/config/packaging_sizes"))?.data ?? {};
  const packaging = packagingConfig.sizes ?? [];
  if (
    !Array.isArray(kitchens) ||
    !Array.isArray(categories) ||
    !Array.isArray(packaging)
  ) {
    throw new Error(
      "La API devolvió un catálogo o una configuración con un formato inesperado.",
    );
  }

  const plan = buildCatalogImportPlan(rawCatalog, {
    kitchens,
    categories,
    packaging,
  });

  console.log(`${apply ? "Aplicando" : "Vista previa"} en ${baseUrl} (catálogo: ${path.basename(catalogPath)}).`);
  for (const kp of plan.kitchenPlans) {
    const label =
      kp.action === "create"
        ? "crear"
        : kp.action === "activate"
          ? "activar"
          : "reutilizar";
    console.log(`Cocina: ${label} ${kp.spec.name}.`);
  }
  console.log(
    `Resumen catálogo -> Categorías: ${plan.summary.categoriesNew}/${plan.summary.categoriesTotal} nuevas | Productos: ${plan.summary.regularProductsNew}/${plan.summary.regularProductsTotal} nuevos | Combos: ${plan.summary.combosNew}/${plan.summary.combosTotal} nuevos | Extras: ${plan.summary.extrasNew}/${plan.summary.extrasTotal} nuevos | Empaques: ${plan.summary.packagingNew}/${plan.summary.packagingTotal} nuevos.`,
  );

  for (const catPlan of plan.categoryPlans) {
    const entries = [
      ...catPlan.products,
      ...catPlan.extras,
      ...catPlan.combos,
    ];
    const pending = entries.filter((entry) => !entry.existing);
    console.log(
      `${catPlan.spec.name}: ${!catPlan.existing ? "crear categoría" : catPlan.needsKitchenUpdate ? `actualizar asignación (${catPlan.spec.kitchenName ?? "sin cocina"})` : "reutilizar categoría"}, ${pending.length} nuevos, ${entries.length - pending.length} existentes.`,
    );
  }
  console.log(
    `Empaques por agregar: ${plan.newPackaging.map(({ name }) => name).join(", ") || "ya registrados"}.`,
  );

  if (plan.differences.length > 0) {
    console.log(`=== Reporte de diferencias (${plan.differences.length}) ===`);
    for (const diff of plan.differences) {
      const target = [diff.category, diff.name].filter(Boolean).join(" / ");
      console.log(`  [${diff.type}] ${target}: ${diff.detail}`);
    }
    console.log(
      "Nota: Los precios, componentes o estados de productos/extras/empaques ya existentes se conservan sin sobrescribir.",
    );
  } else {
    console.log("Reporte de diferencias: 0 discrepancias en registros existentes.");
  }

  for (const note of plan.spec.pending) {
    console.log(`Pendiente: ${note}`);
  }
  if (!apply) return;

  const resolvedKitchenIds = new Map();
  for (const kp of plan.kitchenPlans) {
    const target =
      kp.existing ??
      (await request("POST", "/kitchens", {
        name: kp.spec.name,
        ...(kp.spec.description ? { description: kp.spec.description } : {}),
        isActive: true,
      }));
    if (kp.existing?.isActive === false) {
      await request("PATCH", `/kitchens/${target.id}`, { isActive: true });
    }
    resolvedKitchenIds.set(normalize(kp.spec.name), target.id);
  }

  const productsByName = new Map();
  for (const catPlan of plan.categoryPlans) {
    const targetKitchenId = catPlan.spec.kitchenName
      ? resolvedKitchenIds.get(normalize(catPlan.spec.kitchenName)) ?? null
      : null;
    const assignment = {
      ...(targetKitchenId ? { kitchenId: targetKitchenId } : {}),
      requiresPreparation: catPlan.spec.requiresPreparation,
      ...(catPlan.spec.icon ? { icon: catPlan.spec.icon } : {}),
    };
    const category =
      catPlan.existing ??
      (await request("POST", "/products/categories", {
        label: catPlan.spec.name,
        ...assignment,
      }));
    if (catPlan.existing && catPlan.needsKitchenUpdate) {
      await request("PATCH", `/products/categories/${category.id}`, {
        kitchenId: targetKitchenId,
        requiresPreparation: catPlan.spec.requiresPreparation,
      });
    }
    catPlan.categoryId = category.id;

    for (const { spec: prodSpec, existing } of catPlan.products) {
      const product =
        existing ??
        (await request("POST", "/products", {
          categoryId: category.id,
          name: prodSpec.name,
          ...(prodSpec.description ? { description: prodSpec.description } : {}),
          isActive: prodSpec.isActive,
          hasMultipleSizes: prodSpec.hasMultipleSizes,
          prices: prodSpec.prices,
        }));
      productsByName.set(normalize(prodSpec.name), product);
    }

    for (const { spec: extraSpec, existing } of catPlan.extras) {
      if (!existing) {
        await request("POST", `/products/categories/${category.id}/extras`, {
          name: extraSpec.name,
          isActive: extraSpec.isActive,
          sortOrder: extraSpec.sortOrder,
          prices: extraSpec.prices,
        });
      }
    }
  }

  for (const catPlan of plan.categoryPlans) {
    for (const { spec: comboSpec, existing } of catPlan.combos) {
      if (existing) continue;
      const comboGroups = comboSpec.comboGroups.map((group) => ({
        name: group.name,
        requiredCount: group.requiredCount,
        options: group.options.map((opt) => {
          const component = productsByName.get(normalize(opt.productName));
          if (!component || component.isActive === false) {
            throw new Error(
              `${comboSpec.name}: falta el componente activo ${opt.productName}.`,
            );
          }
          if (
            opt.size &&
            !component.prices?.some(
              ({ size }) => normalize(size) === normalize(opt.size),
            )
          ) {
            throw new Error(
              `${comboSpec.name}: falta el tamaño "${opt.size}" en el componente ${opt.productName}.`,
            );
          }
          return {
            itemProductId: component.id,
            ...(opt.size ? { size: opt.size } : {}),
            extraPrice: opt.extraPrice,
          };
        }),
      }));

      await request("POST", "/products", {
        categoryId: catPlan.categoryId,
        name: comboSpec.name,
        isActive: comboSpec.isActive,
        ...(comboSpec.description ? { description: comboSpec.description } : {}),
        isCombo: true,
        hasMultipleSizes: comboSpec.hasMultipleSizes,
        ...(comboSpec.comboPrice !== undefined
          ? { comboPrice: comboSpec.comboPrice }
          : {}),
        prices: comboSpec.prices,
        comboGroups,
      });
    }
  }

  if (plan.newPackaging.length > 0) {
    await request("PUT", "/config/packaging_sizes", {
      data: {
        ...packagingConfig,
        sizes: [...packaging, ...plan.newPackaging],
      },
    });
  }
  console.log(
    "Carga terminada. Ejecuta de nuevo sin --apply para comprobar que quedan 0 nuevos pendientes.",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    if (process.argv.includes("--apply")) {
      console.error(
        "Si hubo cambios antes del error, revisa la vista previa antes de repetir la carga.",
      );
    }
    process.exitCode = 1;
  });
}
