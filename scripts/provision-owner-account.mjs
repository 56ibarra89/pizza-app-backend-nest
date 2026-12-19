import { createHmac, randomBytes, scrypt as nodeScrypt } from "node:crypto";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { PrismaClient } from "@prisma/client";

const scrypt = promisify(nodeScrypt);
const KEY_LENGTH = 64;
const OWNER_READONLY_ROLE_CODE = "dueno_consulta";
const OWNER_READONLY_PERMISSIONS = [
  {
    code: "home.access",
    module: "Inicio",
    action: "Acceder",
    description: "Acceder al menú principal",
  },
  {
    code: "settings.read",
    module: "Configuración",
    action: "Consultar",
    description: "Consultar configuración del sistema",
  },
  {
    code: "owner.read",
    module: "Consulta del dueño",
    action: "Consultar",
    description:
      "Consultar ventas, pedidos, facturas, frescura y PDF de facturas en el panel del dueño",
  },
];

export async function hashScryptCredential(value) {
  const salt = randomBytes(16);
  const derivedKey = await scrypt(value, salt, KEY_LENGTH);
  return `scrypt$${salt.toString("base64")}$${Buffer.from(derivedKey).toString("base64")}`;
}

export function createPinLookupDigest(pin, pepper) {
  return createHmac("sha256", pepper).update(pin, "utf8").digest("base64url");
}

export function validateOwnerProvisionPayload(payload) {
  if (!payload || typeof payload !== "object") {
    throw new Error(
      "La entrada estándar debe ser un objeto JSON con los datos de la cuenta del dueño.",
    );
  }
  const username = String(payload.username ?? "").trim();
  const firstName = String(payload.firstName ?? "").trim();
  const lastName = String(payload.lastName ?? "").trim();
  const password = String(payload.password ?? "");
  const email = payload.email ? String(payload.email).trim() : null;
  const pin =
    payload.pin !== undefined && payload.pin !== null && String(payload.pin).trim() !== ""
      ? String(payload.pin).trim()
      : null;

  if (!username || !firstName || !lastName) {
    throw new Error("Los campos username, firstName y lastName son obligatorios.");
  }
  if (
    !/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,128}$/.test(
      password,
    )
  ) {
    throw new Error(
      "La contraseña es obligatoria y debe tener entre 8 y 128 caracteres, con mayúscula, minúscula, número y carácter especial (@$!%*?&).",
    );
  }
  if (pin !== null && !/^\d{6}$/.test(pin)) {
    throw new Error("Si se indica pin, debe contener exactamente 6 dígitos numéricos.");
  }

  return { username, firstName, lastName, email, password, pin };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Uso: node scripts/provision-owner-account.mjs [--apply]",
    );
    console.log(
      "Crea o actualiza directamente en PostgreSQL (DATABASE_URL) una cuenta con rol exclusivo de solo lectura 'dueno_consulta' (home.access, settings.read, owner.read).",
    );
    console.log(
      "Diseñado para ejecutarse en Heroku (heroku run) o en local sin abrir POST /users en modo consulta.",
    );
    console.log(
      'JSON por stdin: {"username":"dueno","firstName":"Carlos","lastName":"Pérez","email":"dueno@pizzatogo.ni","password":"...","pin":"123456"}',
    );
    return;
  }

  const apply = args.includes("--apply");
  if (!process.env.DATABASE_URL?.trim()) {
    throw new Error("DATABASE_URL es obligatoria para aprovisionar la cuenta del dueño.");
  }
  if (process.stdin.isTTY) {
    throw new Error("Pasa el JSON de la cuenta del dueño por entrada estándar (stdin).");
  }
  const rawInput = (await text(process.stdin)).trim();
  if (!rawInput) {
    throw new Error("No se recibió JSON en la entrada estándar.");
  }

  const parsed = validateOwnerProvisionPayload(JSON.parse(rawInput));
  const pinPepper = process.env.PIN_PEPPER?.trim() ?? "";
  if (parsed.pin && Buffer.byteLength(pinPepper, "utf8") < 32) {
    throw new Error(
      "PIN_PEPPER (>= 32 bytes) es obligatorio cuando se incluye un PIN de 6 dígitos.",
    );
  }

  const prisma = new PrismaClient();
  try {
    const existing = await prisma.user.findUnique({
      where: { username: parsed.username },
      select: { id: true, username: true, role: true, accessRoleId: true },
    });

    console.log(
      `${apply ? "Aplicando" : "Vista previa"} cuenta de consulta del dueño (${OWNER_READONLY_ROLE_CODE}): ${parsed.username} (${existing ? "ACTUALIZAR ROL/CREDENCIAL" : "CREAR NUEVA"})`,
    );
    if (!apply) {
      return;
    }

    const passwordHash = await hashScryptCredential(parsed.password);
    const pinHash = parsed.pin ? await hashScryptCredential(parsed.pin) : null;
    const pinLookup = parsed.pin ? createPinLookupDigest(parsed.pin, pinPepper) : null;

    const user = await prisma.$transaction(async (tx) => {
      const permissionIds = [];
      for (const def of OWNER_READONLY_PERMISSIONS) {
        const perm = await tx.permission.upsert({
          where: { code: def.code },
          create: def,
          update: {
            module: def.module,
            action: def.action,
            description: def.description,
          },
        });
        permissionIds.push(perm.id);
      }

      const ownerRole = await tx.accessRole.upsert({
        where: { code: OWNER_READONLY_ROLE_CODE },
        create: {
          code: OWNER_READONLY_ROLE_CODE,
          name: "Dueño (Solo Consulta)",
          description:
            "Rol de solo lectura para consultar ventas, pedidos, facturas y PDFs sin permisos operativos de escritura",
          baseRole: "ADMIN",
          isSystem: true,
          isActive: true,
        },
        update: {
          isSystem: true,
          isActive: true,
        },
      });

      await tx.rolePermission.deleteMany({ where: { roleId: ownerRole.id } });
      await tx.rolePermission.createMany({
        data: permissionIds.map((permissionId) => ({
          roleId: ownerRole.id,
          permissionId,
        })),
        skipDuplicates: true,
      });

      return tx.user.upsert({
        where: { username: parsed.username },
        create: {
          username: parsed.username,
          firstName: parsed.firstName,
          lastName: parsed.lastName,
          email: parsed.email,
          passwordHash,
          pinHash,
          pinLookup,
          role: "ADMIN",
          accessRoleId: ownerRole.id,
          isActive: true,
        },
        update: {
          firstName: parsed.firstName,
          lastName: parsed.lastName,
          ...(parsed.email ? { email: parsed.email } : {}),
          passwordHash,
          ...(parsed.pin ? { pinHash, pinLookup } : {}),
          role: "ADMIN",
          accessRoleId: ownerRole.id,
          isActive: true,
          tokenVersion: { increment: 1 },
        },
      });
    });

    console.log(
      `Cuenta de consulta lista: username=${user.username}, id=${user.id}, rolAcceso=${OWNER_READONLY_ROLE_CODE}.`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
