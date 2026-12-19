import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";

const VALID_ROLES = new Set([
  "admin",
  "cajero_principal",
  "cajero",
  "mesero",
  "cocinero",
  "despachador",
  "motorizado",
]);

const ALL_WEEK_DAYS = [
  "MONDAY",
  "TUESDAY",
  "WEDNESDAY",
  "THURSDAY",
  "FRIDAY",
  "SATURDAY",
  "SUNDAY",
];

export function isPrivateLanIpv4(hostname) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = octets;
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

export function validateTargetApiUrl(rawUrl, { allowLan = false } = {}) {
  const base = new URL(rawUrl);
  const isLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  const isAllowedHttp =
    base.protocol === "http:" &&
    (isLoopback || (allowLan && isPrivateLanIpv4(base.hostname)));

  if (
    (base.protocol !== "https:" && !isAllowedHttp) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    throw new Error(
      "Usa una URL HTTPS, HTTP en localhost, o HTTP en IP privada de la LAN pasando --allow-lan.",
    );
  }
  return base.href.replace(/\/+$/, "");
}

export function validateAccountPayload(payload) {
  if (!payload || typeof payload !== "object") {
    throw new Error("La entrada estándar debe ser un objeto JSON con los datos de la cuenta.");
  }
  const username = String(payload.username ?? "").trim();
  const firstName = String(payload.firstName ?? "").trim();
  const lastName = String(payload.lastName ?? "").trim();
  const ownerReadOnly = payload.ownerReadOnly === true;
  const role = ownerReadOnly ? "admin" : String(payload.role ?? "").trim();
  const pin = String(payload.pin ?? "").trim();

  if (!username || !firstName || !lastName) {
    throw new Error("Los campos username, firstName y lastName son obligatorios.");
  }
  if (!VALID_ROLES.has(role)) {
    throw new Error(`Rol inválido "${role}". Roles permitidos: ${[...VALID_ROLES].join(", ")}.`);
  }
  if (!/^\d{6}$/.test(pin)) {
    throw new Error("El campo pin debe contener exactamente 6 dígitos numéricos.");
  }
  if (
    payload.password !== undefined &&
    !/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,128}$/.test(
      String(payload.password),
    )
  ) {
    throw new Error(
      "La contraseña debe tener entre 8 y 128 caracteres, con mayúscula, minúscula, número y carácter especial (@$!%*?&).",
    );
  }

  return {
    createUserBody: {
      username,
      firstName,
      lastName,
      role,
      pin,
      ...(payload.email ? { email: String(payload.email).trim() } : {}),
      ...(payload.password ? { password: String(payload.password) } : {}),
      ...(payload.accessRoleId ? { accessRoleId: String(payload.accessRoleId).trim() } : {}),
      isActive: payload.isActive !== false,
      ...(Array.isArray(payload.workDays) ? { workDays: payload.workDays } : {}),
    },
    kitchenName: payload.kitchenName ? String(payload.kitchenName).trim() : null,
    accessRoleCode: ownerReadOnly
      ? "dueno_consulta"
      : payload.accessRoleCode
        ? String(payload.accessRoleCode).trim()
        : null,
    adminIdentifier: payload.adminIdentifier ? String(payload.adminIdentifier).trim() : null,
    adminPassword: payload.adminPassword ? String(payload.adminPassword) : null,
  };
}

async function main() {
  const [rawUrl, ...args] = process.argv.slice(2);
  if (!rawUrl || rawUrl === "--help" || rawUrl === "-h" || args.includes("--help")) {
    console.log(
      "Uso: node scripts/create-production-account.mjs <API_URL> [--allow-lan] [--apply]",
    );
    console.log(
      "Envía un objeto JSON por entrada estándar (stdin) para no exponer secretos en el historial:",
    );
    console.log(
      '  {"adminIdentifier":"admin","adminPassword":"...","username":"caja1","firstName":"Ana","lastName":"López","role":"cajero_principal","pin":"123456","password":"..."}',
    );
    console.log(
      "Para un cocinero puedes incluir \"kitchenName\": \"Cocina 1\" para asignarlo a esa cocina.",
    );
    console.log("También puedes autenticar con la variable POS_ADMIN_TOKEN.");
    return;
  }

  const allowLan = args.includes("--allow-lan");
  const apply = args.includes("--apply");
  const baseUrl = validateTargetApiUrl(rawUrl, { allowLan });

  if (process.stdin.isTTY) {
    throw new Error("Pasa el JSON de la cuenta por entrada estándar (stdin).");
  }
  const rawInput = (await text(process.stdin)).trim();
  if (!rawInput) {
    throw new Error("No se recibió JSON en la entrada estándar.");
  }
  const parsed = validateAccountPayload(JSON.parse(rawInput));

  let token = process.env.POS_ADMIN_TOKEN?.trim();

  async function request(method, route, body) {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        Accept: "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const detail =
        route === "/auth/login"
          ? "Comprueba las credenciales de administrador."
          : Array.isArray(data?.message)
            ? data.message.join(", ")
            : data?.message;
      throw new Error(`${method} ${route}: HTTP ${response.status}${detail ? ` — ${detail}` : ""}`);
    }
    return data;
  }

  if (!token) {
    if (!parsed.adminIdentifier || !parsed.adminPassword) {
      throw new Error(
        "Define POS_ADMIN_TOKEN o incluye adminIdentifier y adminPassword en el JSON de entrada.",
      );
    }
    const login = await request("POST", "/auth/login", {
      identifier: parsed.adminIdentifier,
      password: parsed.adminPassword,
    });
    token = login?.access_token;
    if (!token) {
      throw new Error("El servidor no devolvió un token de sesión.");
    }
  }

  const existingUsers = await request("GET", "/users");
  const duplicate = Array.isArray(existingUsers)
    ? existingUsers.find(
        (u) =>
          String(u.username ?? "").toLowerCase() ===
          parsed.createUserBody.username.toLowerCase(),
      )
    : null;

  let targetKitchen = null;
  if (parsed.kitchenName) {
    const kitchens = await request("GET", "/kitchens");
    targetKitchen = Array.isArray(kitchens)
      ? kitchens.find(
          (k) =>
            String(k.name ?? "").trim().toLowerCase() ===
            parsed.kitchenName.toLowerCase(),
        )
      : null;
    if (!targetKitchen) {
      throw new Error(`No existe la cocina "${parsed.kitchenName}" en el servidor destino.`);
    }
  }

  if (parsed.accessRoleCode && !parsed.createUserBody.accessRoleId) {
    const accessRoles = await request("GET", "/access-control/roles");
    const matchedRole = Array.isArray(accessRoles)
      ? accessRoles.find(
          (r) =>
            String(r.code ?? "").trim().toLowerCase() ===
            parsed.accessRoleCode.toLowerCase(),
        )
      : null;
    if (!matchedRole) {
      throw new Error(
        `No existe el rol de acceso "${parsed.accessRoleCode}" en el servidor destino.`,
      );
    }
    parsed.createUserBody.accessRoleId = matchedRole.id;
  }

  console.log(`${apply ? "Aplicando" : "Vista previa"} alta de cuenta en ${baseUrl}`);
  console.log(
    `Usuario: ${parsed.createUserBody.username} (${parsed.createUserBody.role}) — ${duplicate ? "YA EXISTE (no se sobrescribirá)" : "NUEVO"}`,
  );
  if (targetKitchen) {
    console.log(`Asignación de cocina: ${targetKitchen.name} (${targetKitchen.id})`);
  }

  if (!apply || duplicate) {
    if (duplicate) {
      console.log(`Cuenta existente detectada con id=${duplicate.id}. Usa la pantalla de administración para editarla si hace falta.`);
    }
    return;
  }

  const created = await request("POST", "/users", parsed.createUserBody);
  console.log(`Cuenta creada: ${created.username} (id=${created.id}, rol=${created.role}).`);

  if (targetKitchen && parsed.createUserBody.role === "cocinero") {
    const days = parsed.createUserBody.workDays ?? ALL_WEEK_DAYS;
    await request("PATCH", `/kitchens/cooks/${created.id}/assignments`, {
      assignments: days.map((dayOfWeek) => ({
        dayOfWeek,
        kitchenId: targetKitchen.id,
      })),
    });
    console.log(`Cocinero ${created.username} asignado a ${targetKitchen.name}.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
