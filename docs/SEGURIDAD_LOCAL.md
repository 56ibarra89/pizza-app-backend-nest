# Seguridad del servidor local

## Usuario limitado de la base de datos

La API no necesita el superusuario de PostgreSQL. Con él, cualquier falla del programa alcanza todo el equipo.

```powershell
# Sólo revisa y explica
powershell -File scripts/local-server/protect-database.ps1

# Aplica el cambio con la API detenida
powershell -File scripts/local-server/start-local-server.ps1 -Action Stop
powershell -File scripts/local-server/protect-database.ps1 -Apply
Start-ScheduledTask PizzaPosBackendApi
```

Haz antes un respaldo desde el programa. El comando crea el usuario `pizza_pos` con clave aleatoria, lo escribe en `.env` y cambia la clave del superusuario. Si un paso falla, la configuración anterior sigue sirviendo.

La clave nueva del superusuario queda cifrada para tu cuenta de Windows. Para verla:

```powershell
(Import-Clixml "$env:LOCALAPPDATA\PizzaToGo\postgres-admin.xml").GetNetworkCredential().Password
```

Guárdala también en un gestor de contraseñas: el archivo no se puede abrir desde otra cuenta ni desde otro equipo.

`scripts/verify-isolated-restore.mjs` y `prisma migrate dev` crean bases temporales. Pásales con `--db-url` o `DATABASE_URL` una conexión con permiso para crearlas; el usuario limitado no lo tiene.

## Respaldos firmados

Cada copia termina con una firma calculada con `PIN_PEPPER`. El programa sólo restaura copias con firma válida, y `psql` rechaza cualquier orden del sistema incluida en el archivo.

Las copias anteriores no tienen firma. Fírmalas una sola vez, y sólo si las creó tu propio servidor:

```powershell
node scripts/sign-backup.mjs storage/backups/<respaldo.sql>
```

Guarda `PIN_PEPPER` fuera del equipo. En otro servidor con el mismo valor, las copias se restauran sin más pasos. Con otro valor hay que firmarlas allí y volver a asignar los PIN.

## Copia cifrada fuera del equipo

Cada cinco minutos, el servidor del negocio compara sus respaldos con un cubo privado de Cloudflare R2 y sube los que falten. Salen comprimidos y cifrados (AES-256-GCM) con una clave que se obtiene de `PIN_PEPPER`. Sin internet, el respaldo local se hace igual y la copia sale cuando vuelve la conexión. Si un respaldo lleva más de un día sin copia, el programa avisa.

**Sin el `PIN_PEPPER` que tenía el servidor al crearlas, esas copias no se pueden abrir.** Guárdalo en un gestor de contraseñas y en papel, fuera del equipo. Si algún día lo cambias, conserva también el anterior.

Para activarla:

1. En Cloudflare crea un cubo privado solo para respaldos, distinto del de las fotos.
2. En la configuración del cubo agrega una regla de bloqueo de 30 días, para que nadie pueda borrar ni reemplazar copias recientes, y una regla de ciclo de vida que las elimine a los 90 días. Ese plazo debe ser mayor que los días de retención del programa.
3. Crea una llave con permiso **Object Read & Write** limitada a ese cubo.
4. Ejecuta `powershell -File scripts/local-server/save-cloud-backup-key.ps1`, agrega a `.env` la línea que muestra y reinicia la API.

El programa nunca borra copias del cubo, aunque elimines el respaldo en Administración.

Para recuperar una copia, en este equipo o en otro con el mismo `PIN_PEPPER` en `.env`:

```powershell
# Lista las copias
node scripts/recover-cloud-backup.mjs

# Descarga y descifra una; también acepta un archivo .enc bajado desde Cloudflare
node scripts/recover-cloud-backup.mjs <respaldo.sql> <carpeta>
```

El comando no toca la base. Restaura después el `.sql` desde Administración > Respaldos y bórralo al terminar, porque ya no está cifrado.

En una API de ensayo deja vacío `BACKUP_R2_CREDENTIAL_FILE`.

## Entrada con PIN

El PIN abre sesión sólo en el servidor del negocio. En la nube (`SYNC_ROLE=receiver` o Heroku) se entra con usuario y contraseña. Allí el PIN sirve únicamente para que un responsable autorice una acción dentro de una sesión abierta.

Antes de trabajar con «Solo nube», asigna contraseña a cada persona que vaya a entrar. `PIN_LOGIN_ENABLED=true` permite el PIN en la nube durante una emergencia; quítalo al terminar.

## Código del teléfono

Un administrador puede activar en **Mi cuenta > Seguridad** un segundo código para entrar en la nube. Se genera en su teléfono con Google Authenticator, Microsoft Authenticator u otra aplicación compatible (TOTP, RFC 6238). El servidor del negocio no lo pide.

Se activa en el servidor del negocio y llega a la nube con la sincronización de cuentas. Los dos servidores necesitan el mismo `PIN_PEPPER`, porque la clave viaja y se guarda cifrada con él. Si son distintos, el programa no deja activarlo y Administración > Cuentas lo avisa.

Para corregirlo, copia en la nube el `PIN_PEPPER` del servidor del negocio, nunca al revés: el del negocio protege los PIN y firma los respaldos. Si `.env` tiene más de una línea `PIN_PEPPER`, vale la última. Después abre cada cuenta en **Cuentas** y guárdala para volver a enviarla.

Si se pierde el teléfono:

1. En el servidor del negocio, entra con tu PIN y quítalo en **Mi cuenta** con tu contraseña. También se quita en la nube.
2. Si el negocio no tiene conexión, entra en la nube con uno de los códigos de recuperación. Cada uno sirve una sola vez.

Actualiza primero la nube y después el servidor del negocio. Si se activa mientras la nube tiene una versión anterior, quítalo y vuelve a activarlo cuando esté actualizada.

`PIN_LOGIN_ENABLED=true` también permite entrar en la nube sin este código. Los scripts que entran en la nube con usuario y contraseña necesitan una cuenta que no lo tenga activo.

## Cuentas

Administración > Cuentas avisa si el PIN de la instalación sigue activo, si todas las cuentas son de administrador, si alguna no tiene contraseña, si un administrador no activó el código del teléfono o si la API usa el superusuario. Después de cambiar el PIN inicial, borra `SEED_ADMIN_PIN` y `SEED_ADMIN_PASSWORD` de `.env`.
