import { pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";

export const OWNER_READONLY_ROLE_CODE = "dueno_consulta";

export function classifyOperationalAccountAction(user, mode) {
  const isOwnerReadOnly = user.accessRole?.code === OWNER_READONLY_ROLE_CODE;
  if (isOwnerReadOnly) {
    return {
      skip: true,
      reason: "Cuenta de solo consulta del dueño (permanece activa siempre).",
    };
  }
  if (mode === "disable-operational") {
    return {
      skip: false,
      targetIsActive: false,
      bumpTokenVersion: true,
    };
  }
  if (mode === "enable-operational") {
    return {
      skip: false,
      targetIsActive: true,
      bumpTokenVersion: false,
    };
  }
  // sync-standby: aprovisiona cuentas operativas en espera (deshabilitadas mientras Heroku esté en consulta)
  return {
    skip: false,
    targetIsActive: false,
    bumpTokenVersion: true,
  };
}

export function buildStandbyUserCopyPlan(localUsers, existingRemoteById = new Map()) {
  const plan = [];
  for (const user of localUsers) {
    if (user.accessRole?.code === OWNER_READONLY_ROLE_CODE) {
      continue;
    }
    if (!user.isActive) {
      continue;
    }
    const existing = existingRemoteById.get(user.id) ?? null;
    plan.push({
      id: user.id,
      username: user.username,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role,
      accessRoleCode: user.accessRole?.code ?? user.role.toLowerCase(),
      workDays: user.workDays ?? [],
      kitchenAssignmentsCount: user.kitchenAssignments?.length ?? 0,
      waiterZonesCount: user.waiterZoneAssignments?.length ?? 0,
      operation: existing ? "UPDATE_STANDBY_DISABLED" : "CREATE_STANDBY_DISABLED",
    });
  }
  return plan;
}

async function syncStandbyAccounts({ apply }) {
  const localUrl = process.env.LOCAL_DATABASE_URL || process.env.DATABASE_URL;
  const remoteUrl = process.env.REMOTE_DATABASE_URL;
  if (!localUrl || !remoteUrl) {
    throw new Error(
      "Para --mode sync-standby debes definir LOCAL_DATABASE_URL (o DATABASE_URL) y REMOTE_DATABASE_URL.",
    );
  }
  const samePinPepper = process.env.SAME_PIN_PEPPER === "true";

  const localPrisma = new PrismaClient({ datasources: { db: { url: localUrl } } });
  const remotePrisma = new PrismaClient({ datasources: { db: { url: remoteUrl } } });

  try {
    const [localUsers, remoteUsers, remoteKitchens] = await Promise.all([
      localPrisma.user.findMany({
        where: { isActive: true },
        include: {
          accessRole: {
            include: { permissions: { include: { permission: true } } },
          },
          kitchenAssignments: true,
          waiterZoneAssignments: true,
        },
        orderBy: { username: "asc" },
      }),
      remotePrisma.user.findMany({ select: { id: true, username: true } }),
      remotePrisma.kitchen.findMany({ select: { id: true } }),
    ]);

    const remoteById = new Map(remoteUsers.map((u) => [u.id, u]));
    const remoteKitchenIds = new Set(remoteKitchens.map((k) => k.id));
    const plan = buildStandbyUserCopyPlan(localUsers, remoteById);

    console.log(
      `${apply ? "Aplicando" : "Vista previa"} aprovisionamiento seguro de cuentas operativas en espera (${plan.length} cuentas, isActive=false hasta activar contingencia):`,
    );
    for (const item of plan) {
      console.log(
        `  • ${item.username} [${item.role} / ${item.accessRoleCode}] (${item.operation}) — asignaciones cocina=${item.kitchenAssignmentsCount}, zonas mesero=${item.waiterZonesCount}`,
      );
    }

    if (!apply) return;

    await remotePrisma.$transaction(async (tx) => {
      for (const user of localUsers) {
        if (user.accessRole?.code === OWNER_READONLY_ROLE_CODE || !user.isActive) {
          continue;
        }

        let targetAccessRoleId = null;
        if (user.accessRole) {
          const ar = await tx.accessRole.upsert({
            where: { code: user.accessRole.code },
            create: {
              code: user.accessRole.code,
              name: user.accessRole.name,
              description: user.accessRole.description,
              baseRole: user.accessRole.baseRole,
              isSystem: user.accessRole.isSystem,
              isActive: true,
            },
            update: {
              name: user.accessRole.name,
              isActive: true,
            },
          });
          targetAccessRoleId = ar.id;

          const permCodes = user.accessRole.permissions.map(
            (rp) => rp.permission.code,
          );
          if (permCodes.length > 0) {
            const remotePerms = await tx.permission.findMany({
              where: { code: { in: permCodes } },
              select: { id: true },
            });
            await tx.rolePermission.createMany({
              data: remotePerms.map((p) => ({
                roleId: ar.id,
                permissionId: p.id,
              })),
              skipDuplicates: true,
            });
          }
        }

        // Resolver colisión de username si existía una cuenta de pruebas con otro UUID
        const usernameConflict = await tx.user.findFirst({
          where: { username: user.username, id: { not: user.id } },
          select: { id: true },
        });
        if (usernameConflict) {
          await tx.user.update({
            where: { id: usernameConflict.id },
            data: {
              username: `${user.username}__old_${usernameConflict.id.slice(0, 6)}`,
              isActive: false,
              tokenVersion: { increment: 1 },
            },
          });
        }

        const common = {
          username: user.username,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          passwordHash: user.passwordHash,
          // Sólo copiar pinLookup directo cuando PIN_PEPPER coincide; si es distinto, login por usuario/contraseña sigue operativo
          pinHash: samePinPepper ? user.pinHash : null,
          pinLookup: samePinPepper ? user.pinLookup : null,
          role: user.role,
          accessRoleId: targetAccessRoleId,
          // Importante: quedan deshabilitadas mientras Heroku opera en modo consulta
          isActive: false,
          workDays: user.workDays,
        };

        await tx.user.upsert({
          where: { id: user.id },
          create: { id: user.id, ...common },
          update: { ...common, tokenVersion: { increment: 1 } },
        });

        await tx.cookKitchenAssignment.deleteMany({ where: { userId: user.id } });
        const validKitchenAssignments = (user.kitchenAssignments ?? []).filter(
          (ka) => remoteKitchenIds.has(ka.kitchenId),
        );
        if (validKitchenAssignments.length > 0) {
          await tx.cookKitchenAssignment.createMany({
            data: validKitchenAssignments.map((ka) => ({
              userId: user.id,
              kitchenId: ka.kitchenId,
              dayOfWeek: ka.dayOfWeek,
            })),
          });
        }

        await tx.waiterZoneAssignment.deleteMany({ where: { userId: user.id } });
        if ((user.waiterZoneAssignments ?? []).length > 0) {
          await tx.waiterZoneAssignment.createMany({
            data: user.waiterZoneAssignments.map((wz) => ({
              userId: user.id,
              day: wz.day,
              floor: wz.floor,
            })),
          });
        }
      }
    });

    console.log(
      "Cuentas operativas aprovisionadas en espera (deshabilitadas hasta activar contingencia).",
    );
  } finally {
    await Promise.all([localPrisma.$disconnect(), remotePrisma.$disconnect()]);
  }
}

async function toggleOperationalAccounts({ mode, apply }) {
  const dbUrl = process.env.REMOTE_DATABASE_URL || process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error("Define DATABASE_URL o REMOTE_DATABASE_URL.");
  }
  const prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });
  try {
    const users = await prisma.user.findMany({
      include: { accessRole: { select: { code: true } } },
      orderBy: { username: "asc" },
    });

    const targets = users.filter(
      (u) => !classifyOperationalAccountAction(u, mode).skip,
    );
    const targetActive = mode === "enable-operational";

    console.log(
      `${apply ? "Aplicando" : "Vista previa"} ${mode}: ${targets.length} cuentas operativas pasarán a isActive=${targetActive} (dueno_consulta se conserva activa).`,
    );
    if (!apply || targets.length === 0) return;

    const targetIds = targets.map((t) => t.id);
    const res = await prisma.user.updateMany({
      where: { id: { in: targetIds } },
      data: {
        isActive: targetActive,
        tokenVersion: { increment: 1 },
      },
    });
    console.log(
      `Actualizadas ${res.count} cuentas operativas (isActive=${targetActive}, sesiones previas revocadas).`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Uso: node scripts/provision-contingency-accounts.mjs --mode <sync-standby|enable-operational|disable-operational> [--apply]",
    );
    console.log(
      "  sync-standby        Copia cuentas operativas y asignaciones de cocina/mesas de LOCAL_DATABASE_URL a REMOTE_DATABASE_URL dejándolas isActive=false.",
    );
    console.log(
      "  enable-operational  Habilita las cuentas operativas en Heroku al abrir un período de contingencia.",
    );
    console.log(
      "  disable-operational Deshabilita las cuentas operativas y revoca sus tokens al cerrar la contingencia (conservando dueno_consulta activa).",
    );
    return;
  }

  const modeIdx = args.indexOf("--mode");
  const mode = modeIdx >= 0 ? args[modeIdx + 1] : "sync-standby";
  const apply = args.includes("--apply");

  if (mode === "sync-standby") {
    await syncStandbyAccounts({ apply });
  } else if (
    mode === "enable-operational" ||
    mode === "disable-operational"
  ) {
    await toggleOperationalAccounts({ mode, apply });
  } else {
    throw new Error(
      `Modo inválido "${mode}". Usa sync-standby, enable-operational o disable-operational.`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
