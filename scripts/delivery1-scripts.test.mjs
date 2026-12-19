import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  buildCatalogImportPlan,
  normalizeCatalogSpec,
} from "./import-pizza-to-go-catalog.mjs";
import {
  buildExportedCatalogSnapshot,
  verifyExportedCatalog,
} from "./export-pizza-app-catalog.mjs";
import {
  evaluateRestoreReport,
  REQUIRED_CORE_TABLES,
  sanitizeTempDbName,
} from "./verify-isolated-restore.mjs";
import {
  isPrivateLanIpv4,
  validateAccountPayload,
  validateTargetApiUrl,
} from "./create-production-account.mjs";

test("export-pizza-app-catalog verifica conteos e integridad de combos", () => {
  const snapshot = buildExportedCatalogSnapshot({
    kitchens: [{ id: "k-1", name: "Cocina 1", isActive: true }],
    categories: [
      {
        id: "c-1",
        label: "Pizzas",
        kitchenId: "k-1",
        requiresPreparation: true,
        extras: [{ name: "Queso", isActive: true, sortOrder: 0, prices: [{ size: "grande", price: 80 }] }],
        items: [
          {
            name: "Suprema",
            isActive: true,
            hasMultipleSizes: true,
            isCombo: false,
            prices: [{ size: "grande", price: 540 }],
          },
        ],
      },
      {
        id: "c-2",
        label: "Combos",
        kitchenId: "k-1",
        requiresPreparation: true,
        extras: [],
        items: [
          {
            name: "Combo Test",
            isActive: true,
            hasMultipleSizes: false,
            isCombo: true,
            prices: [{ size: "único", price: 950 }],
            comboGroups: [
              {
                name: "Pizza",
                requiredCount: 1,
                options: [{ itemProductName: "Suprema", size: "grande", extraPrice: 0 }],
              },
            ],
          },
        ],
      },
    ],
    packagingConfig: { sizes: [{ name: "Grande", price: 50 }] },
  });

  const verification = verifyExportedCatalog(snapshot);
  assert.equal(verification.valid, true);
  assert.equal(verification.counts.categories, 2);
  assert.equal(verification.counts.totalProducts, 2);
  assert.equal(verification.counts.combos, 1);
  assert.equal(verification.counts.extras, 1);

  // Al importar exactamente el mismo estado, debe reportar 0 nuevos y 0 diferencias
  const plan = buildCatalogImportPlan(snapshot, {
    kitchens: [{ id: "k-1", name: "Cocina 1", isActive: true }],
    categories: [
      {
        id: "c-1",
        label: "Pizzas",
        kitchenId: "k-1",
        requiresPreparation: true,
        extras: [{ id: "e-1", name: "Queso", isActive: true, prices: [{ size: "grande", price: 80 }] }],
        items: [
          {
            id: "p-1",
            name: "Suprema",
            isActive: true,
            hasMultipleSizes: true,
            prices: [{ size: "grande", price: 540 }],
          },
        ],
      },
      {
        id: "c-2",
        label: "Combos",
        kitchenId: "k-1",
        requiresPreparation: true,
        extras: [],
        items: [
          {
            id: "p-combo-1",
            name: "Combo Test",
            isActive: true,
            isCombo: true,
            prices: [{ size: "único", price: 950 }],
            comboGroups: [
              {
                name: "Pizza",
                requiredCount: 1,
                options: [{ itemProductId: "p-1", size: "grande", extraPrice: 0 }],
              },
            ],
          },
        ],
      },
    ],
    packaging: [{ name: "Grande", price: 50 }],
  });

  assert.equal(plan.summary.categoriesNew, 0);
  assert.equal(plan.summary.regularProductsNew, 0);
  assert.equal(plan.summary.combosNew, 0);
  assert.equal(plan.summary.differencesCount, 0);

  // Detectar diferencia en precio de empaque y componente de combo
  const diffPlan = buildCatalogImportPlan(snapshot, {
    kitchens: [{ id: "k-1", name: "Cocina 1", isActive: true }],
    categories: [
      {
        id: "c-1",
        label: "Pizzas",
        kitchenId: "k-1",
        requiresPreparation: true,
        extras: [{ id: "e-1", name: "Queso", isActive: true, prices: [{ size: "grande", price: 80 }] }],
        items: [{ id: "p-1", name: "Suprema", isActive: true, prices: [{ size: "grande", price: 500 }] }],
      },
      {
        id: "c-2",
        label: "Combos",
        kitchenId: "k-1",
        requiresPreparation: true,
        extras: [],
        items: [
          {
            id: "p-combo-1",
            name: "Combo Test",
            isActive: true,
            isCombo: true,
            prices: [{ size: "único", price: 950 }],
            comboGroups: [
              {
                name: "Pizza",
                requiredCount: 1,
                options: [{ itemProductId: "p-1", size: "mediana", extraPrice: 0 }],
              },
            ],
          },
        ],
      },
    ],
    packaging: [{ name: "Grande", price: 40 }],
  });
  assert.equal(diffPlan.differences.some((d) => d.type === "product-diff"), true);
  assert.equal(diffPlan.differences.some((d) => d.type === "combo-diff"), true);
  assert.equal(diffPlan.differences.some((d) => d.type === "packaging-diff"), true);
});

test("catálogo compacto pizza-to-go-diriamba normaliza combos y valida URLs LAN", async () => {
  const raw = JSON.parse(
    await readFile(new URL("./catalogs/pizza-to-go-diriamba.json", import.meta.url), "utf8"),
  );
  const spec = normalizeCatalogSpec(raw);
  assert.equal(spec.combos.length, 8);
  assert.equal(spec.combos[0].comboGroups.length, 4);

  assert.equal(isPrivateLanIpv4("192.168.1.50"), true);
  assert.equal(isPrivateLanIpv4("8.8.8.8"), false);
  assert.throws(() => validateTargetApiUrl("http://192.168.1.50:3000", { allowLan: false }));
  assert.equal(
    validateTargetApiUrl("http://192.168.1.50:3000/", { allowLan: true }),
    "http://192.168.1.50:3000",
  );
});

test("verify-isolated-restore y create-production-account validan invariantes", () => {
  assert.equal(
    sanitizeTempDbName("pizza_restore_drill_123_456"),
    "pizza_restore_drill_123_456",
  );
  assert.throws(() => sanitizeTempDbName("pizza_app; DROP DATABASE postgres;"));

  const report = evaluateRestoreReport({
    coreTablesCount: REQUIRED_CORE_TABLES.length,
    users: { activeTotal: 3, activeAdmins: 1 },
    catalog: { activeCategories: 10, activeProducts: 50, activeCombos: 8, activeExtras: 24 },
    orders: { total: 12, paid: 10, invoicesIssued: 10 },
    payments: { totalCount: 10 },
    shifts: { total: 2 },
    correlativos: [{ serie: "AUTO-202612", actual: 10, hasta: 999999, estado: "ACTIVO" }],
  });
  assert.equal(report.passed, true);

  const account = validateAccountPayload({
    username: "caja_prod",
    firstName: "María",
    lastName: "Pérez",
    role: "cajero_principal",
    pin: "654321",
    password: "Password1!",
  });
  assert.equal(account.createUserBody.username, "caja_prod");
  assert.throws(() =>
    validateAccountPayload({
      username: "malo",
      firstName: "A",
      lastName: "B",
      role: "cajero",
      pin: "12",
    }),
  );
});
