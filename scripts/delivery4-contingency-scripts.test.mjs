import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildStandbyUserCopyPlan,
  classifyOperationalAccountAction,
} from "./provision-contingency-accounts.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

test("Entrega 4: provision-contingency-accounts aprovisiona personal deshabilitado en espera y preserva siempre activa dueno_consulta", () => {
  const users = [
    {
      id: "u-owner",
      username: "dueno",
      firstName: "Carlos",
      lastName: "Pérez",
      role: "ADMIN",
      isActive: true,
      accessRole: { code: "dueno_consulta" },
    },
    {
      id: "u-cashier",
      username: "caja1",
      firstName: "Ana",
      lastName: "López",
      role: "CAJERO_PRINCIPAL",
      isActive: true,
      accessRole: { code: "cajero_principal" },
      kitchenAssignments: [],
      waiterZoneAssignments: [],
    },
    {
      id: "u-cook",
      username: "cocina1",
      firstName: "Pedro",
      lastName: "Ruiz",
      role: "COCINERO",
      isActive: true,
      accessRole: { code: "cocinero" },
      kitchenAssignments: [{ dayOfWeek: "MONDAY", kitchenId: "k-1" }],
      waiterZoneAssignments: [],
    },
  ];

  assert.equal(
    classifyOperationalAccountAction(users[0], "disable-operational").skip,
    true,
  );
  assert.deepEqual(
    classifyOperationalAccountAction(users[1], "disable-operational"),
    { skip: false, targetIsActive: false, bumpTokenVersion: true },
  );
  assert.deepEqual(
    classifyOperationalAccountAction(users[1], "enable-operational"),
    { skip: false, targetIsActive: true, bumpTokenVersion: false },
  );

  const plan = buildStandbyUserCopyPlan(users, new Map([["u-cashier", { id: "u-cashier" }]]));
  assert.equal(plan.length, 2);
  assert.equal(plan[0].username, "caja1");
  assert.equal(plan[0].operation, "UPDATE_STANDBY_DISABLED");
  assert.equal(plan[1].username, "cocina1");
  assert.equal(plan[1].operation, "CREATE_STANDBY_DISABLED");
  assert.equal(plan[1].kitchenAssignmentsCount, 1);
});

test("Entrega 4: isolate-local-server.ps1 escribe bloqueo persistente en disco y permite arrancar en modo recovery", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pos-fence-ps1-"));
  const fenceFile = path.join(tmpDir, ".pos-write-authority-fence.json");
  const scriptPath = path.join(__dirname, "local-server", "isolate-local-server.ps1");

  try {
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
        "-Action",
        "Fence",
        "-ServiceName",
        "NonExistentPosTestSvc",
        "-AuthorizedBy",
        "francisco",
        "-Reason",
        "Simulacro de aislamiento",
      ],
      {
        env: { ...process.env, POS_ISOLATION_FENCE_FILE: fenceFile, POS_ADMIN_TOKEN: "" },
        stdio: "pipe",
      },
    );

    const fenced = JSON.parse(fs.readFileSync(fenceFile, "utf8").replace(/^\uFEFF/, ""));
    assert.equal(fenced.locked, true);
    assert.equal(fenced.mode, "fenced_isolated");
    assert.ok(fenced.fenceToken.startsWith("fence-"));

    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
        "-Action",
        "StartInRecovery",
        "-ServiceName",
        "NonExistentPosTestSvc",
      ],
      {
        env: { ...process.env, POS_ISOLATION_FENCE_FILE: fenceFile },
        stdio: "pipe",
      },
    );

    const recovery = JSON.parse(fs.readFileSync(fenceFile, "utf8").replace(/^\uFEFF/, ""));
    assert.equal(recovery.locked, true);
    assert.equal(recovery.mode, "recovery");
    assert.equal(recovery.fenceToken, fenced.fenceToken);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
