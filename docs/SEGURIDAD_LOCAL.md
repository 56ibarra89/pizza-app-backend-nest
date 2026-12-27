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

## Entrada con PIN

El PIN abre sesión sólo en el servidor del negocio. En la nube (`SYNC_ROLE=receiver` o Heroku) se entra con usuario y contraseña. Allí el PIN sirve únicamente para que un responsable autorice una acción dentro de una sesión abierta.

Antes de trabajar con «Solo nube», asigna contraseña a cada persona que vaya a entrar. `PIN_LOGIN_ENABLED=true` permite el PIN en la nube durante una emergencia; quítalo al terminar.

## Cuentas

Administración > Cuentas avisa si el PIN de la instalación sigue activo, si todas las cuentas son de administrador, si alguna no tiene contraseña o si la API usa el superusuario. Después de cambiar el PIN inicial, borra `SEED_ADMIN_PIN` y `SEED_ADMIN_PASSWORD` de `.env`.
