import test from "node:test";
import assert from "node:assert/strict";
import { validateAccountPayload } from "./create-production-account.mjs";
import {
  estimateMonthlyEcoDynoHours,
  estimateTwelveMonthStorageProjection,
} from "./measure-heroku-capacity-and-retention.mjs";
import {
  createPinLookupDigest,
  hashScryptCredential,
  validateOwnerProvisionPayload,
} from "./provision-owner-account.mjs";

test("Entrega 3: proyección de PostgreSQL de 12 meses y presupuesto de 1,000 horas Eco", () => {
  const proj100 = estimateTwelveMonthStorageProjection({
    baselineMb: 11.5,
    dailyOrders: 100,
    planMaxMb: 1024,
  });
  assert.equal(proj100.annualOrders, 36500);
  assert.equal(proj100.warningMb, 716.8);
  assert.equal(proj100.criticalMb, 870.4);
  assert.equal(proj100.alertLevel, "OK");
  assert.ok(proj100.projectedMb > 150 && proj100.projectedMb < 400);

  const projHigh = estimateTwelveMonthStorageProjection({
    baselineMb: 11.5,
    dailyOrders: 520,
    planMaxMb: 1024,
  });
  assert.equal(projHigh.alertLevel, "CRITICAL_85");

  const ecoNormal = estimateMonthlyEcoDynoHours({
    openHoursPerDay: 12,
    daysPerMonth: 31,
    offHoursOwnerConsultationsPerDay: 2,
    otherEcoAppsMonthlyHours: 160,
  });
  assert.equal(ecoNormal.posAppMonthlyHours, 418.5);
  assert.equal(ecoNormal.totalAccountMonthlyHours, 578.5);
  assert.equal(ecoNormal.status, "OK");
  assert.ok(ecoNormal.remainingPoolHours > 400);
});

test("Entrega 3: aprovisionamiento de cuenta de solo lectura dueno_consulta valida credenciales y genera formato scrypt compatible", async () => {
  const parsedOwner = validateOwnerProvisionPayload({
    username: "dueno",
    firstName: "Carlos",
    lastName: "Pérez",
    email: "dueno@pizzatogo.ni",
    password: "OwnerPassword1!",
    pin: "654321",
  });
  assert.equal(parsedOwner.username, "dueno");
  assert.equal(parsedOwner.pin, "654321");

  const scryptHash = await hashScryptCredential("OwnerPassword1!");
  const parts = scryptHash.split("$");
  assert.equal(parts[0], "scrypt");
  assert.equal(Buffer.from(parts[1], "base64").length, 16);
  assert.equal(Buffer.from(parts[2], "base64").length, 64);

  const digest = createPinLookupDigest(
    "654321",
    "0123456789abcdef0123456789abcdef",
  );
  assert.ok(digest.length >= 32);

  assert.throws(
    () =>
      validateOwnerProvisionPayload({
        username: "dueno",
        firstName: "Carlos",
        lastName: "Pérez",
        password: "debil",
      }),
    /contraseña es obligatoria/,
  );

  const viaAccountScript = validateAccountPayload({
    username: "dueno_remoto",
    firstName: "Ana",
    lastName: "Gómez",
    ownerReadOnly: true,
    pin: "112233",
    password: "OwnerPassword1!",
  });
  assert.equal(viaAccountScript.createUserBody.role, "admin");
  assert.equal(viaAccountScript.accessRoleCode, "dueno_consulta");
});
