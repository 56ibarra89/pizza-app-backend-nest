# Deja de usar el superusuario de PostgreSQL en la API local.
#
#   Sin -Apply  Sólo revisa y explica qué haría.
#   -Apply      Crea un usuario limitado con clave aleatoria, lo escribe en .env y cambia la
#               clave del superusuario. La API debe estar detenida.
#
# La clave nueva del superusuario queda en -CredentialFile, cifrada por Windows para esta
# cuenta. Las claves no se muestran. Detalles y recuperación: docs/SEGURIDAD_LOCAL.md
param(
  [switch]$Apply,
  [string]$EnvFile = "",
  [string]$RoleName = "pizza_pos",
  [string]$CredentialFile = "$env:LOCALAPPDATA\PizzaToGo\postgres-admin.xml",
  [string]$PsqlPath = "",
  [int]$ApiPort = 3000
)

$ErrorActionPreference = "Stop"
if (-not $EnvFile) { $EnvFile = Join-Path (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path ".env" }
if ($RoleName -cnotmatch '^[a-z][a-z0-9_]{2,40}$') { throw "Nombre de usuario no válido: $RoleName" }

$envText = [IO.File]::ReadAllText($EnvFile)
# Si una clave se repite vale la última, igual que en la API.
function Get-EnvMatch([string]$Name) {
  [regex]::Matches($envText, "(?m)^(?<key>[ \t]*$Name[ \t]*=[ \t]*)(?<quote>[""']?)(?<value>[^""'\r\n]+?)\k<quote>[ \t]*(?=\r?$)") | Select-Object -Last 1
}
$urlMatch = Get-EnvMatch "DATABASE_URL"
if (-not $urlMatch) { throw "$EnvFile no tiene DATABASE_URL." }
$url = [Uri]$urlMatch.Groups["value"].Value
if ($url.Host -notin "localhost", "127.0.0.1", "[::1]") { throw "Este comando sólo protege una base de este equipo." }
$userParts = $url.UserInfo.Split(":", 2)
$currentUser = [Uri]::UnescapeDataString($userParts[0])
$currentPassword = [Uri]::UnescapeDataString("$($userParts[1])")
$database = [Uri]::UnescapeDataString($url.AbsolutePath.TrimStart("/"))
$port = if ($url.Port -gt 0) { $url.Port } else { 5432 }

if (-not $PsqlPath) {
  $configured = Get-EnvMatch "PSQL_PATH"
  $PsqlPath = if ($configured) { $configured.Groups["value"].Value } else { "psql.exe" }
}

function Invoke-Sql([string]$User, [string]$Password, [string]$Sql) {
  $previous = $env:PGPASSWORD
  try {
    # Por la entrada estándar: así ninguna clave aparece en la lista de procesos.
    $env:PGPASSWORD = $Password
    $output = $Sql | & $PsqlPath -X -q -t -A -v ON_ERROR_STOP=1 --single-transaction -h $url.DnsSafeHost -p $port -U $User -d $database -f -
    if ($LASTEXITCODE -ne 0) { throw "PostgreSQL rechazó la operación del usuario $User." }
    return "$output".Trim()
  } finally { $env:PGPASSWORD = $previous }
}

function New-RandomPassword {
  $bytes = New-Object byte[] 32
  $random = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $random.GetBytes($bytes) } finally { $random.Dispose() }
  -join ($bytes | ForEach-Object { $_.ToString("x2") })
}

$isSuperuser = Invoke-Sql $currentUser $currentPassword "SELECT rolsuper FROM pg_roles WHERE rolname = current_user;"
if ($isSuperuser -ne "t") {
  Write-Output "La API ya usa un usuario limitado ($currentUser). No hay nada que cambiar."
  exit 0
}
Write-Output "La API usa el superusuario '$currentUser' en la base '$database' (puerto $port)."
if (-not $Apply) {
  Write-Output "Con -Apply se creará '$RoleName', se actualizará $EnvFile y se cambiará la clave de '$currentUser'."
  exit 0
}
if (Get-NetTCPConnection -State Listen -LocalPort $ApiPort -ErrorAction SilentlyContinue) {
  throw "Detén primero el servidor local: start-local-server.ps1 -Action Stop"
}
if (Test-Path -LiteralPath $CredentialFile) {
  throw "Ya existe $CredentialFile. Muévelo a un lugar seguro antes de continuar."
}

$rolePassword = New-RandomPassword
$adminPassword = New-RandomPassword

# 1. Usuario limitado, dueño sólo de las tablas del programa.
Invoke-Sql $currentUser $currentPassword @"
SET client_min_messages = warning;
DO `$do`$
DECLARE item record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$RoleName') THEN
    CREATE ROLE $RoleName;
  END IF;
  ALTER ROLE $RoleName LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '$rolePassword';
  -- CREATE permite restaurar respaldos, que vuelven a crear el esquema.
  EXECUTE format('GRANT CONNECT, CREATE, TEMPORARY ON DATABASE %I TO $RoleName', current_database());
  ALTER SCHEMA public OWNER TO $RoleName;
  FOR item IN
    SELECT CASE WHEN c.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END AS kind, c.oid::regclass::text AS name
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
        AND (d.deptype = 'e' OR (c.relkind = 'S' AND d.deptype IN ('a', 'i'))))
  LOOP
    EXECUTE format('ALTER %s %s OWNER TO $RoleName', item.kind, item.name);
  END LOOP;
  FOR item IN
    SELECT t.oid::regtype::text AS name FROM pg_type t
    WHERE t.typnamespace = 'public'::regnamespace AND t.typtype = 'e'
  LOOP
    EXECUTE format('ALTER TYPE %s OWNER TO $RoleName', item.name);
  END LOOP;
  FOR item IN
    SELECT p.oid::regprocedure::text AS name FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER ROUTINE %s OWNER TO $RoleName', item.name);
  END LOOP;
END
`$do`$;
"@ | Out-Null

# 2. Comprobar que ese usuario puede trabajar antes de tocar la configuración.
$foreign = Invoke-Sql $RoleName $rolePassword @"
CREATE TABLE public.comprobacion_permisos (id int);
DROP TABLE public.comprobacion_permisos;
SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tableowner <> current_user;
"@
if ($foreign -ne "0") { throw "Quedaron $foreign tablas sin transferir. No se cambió la configuración." }

# 3. Configuración nueva, lista para sustituir a la actual.
$newUrl = "postgresql://${RoleName}:$rolePassword@$($url.Authority)$($url.PathAndQuery)"
$value = $urlMatch.Groups["value"]
$newText = $envText.Remove($value.Index, $value.Length).Insert($value.Index, $newUrl)
$pendingEnv = "$EnvFile.nuevo"
[IO.File]::WriteAllText($pendingEnv, $newText, (New-Object Text.UTF8Encoding($false)))

# 4. Clave nueva del superusuario: primero se guarda y después se aplica.
try {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $CredentialFile) | Out-Null
  $secure = ConvertTo-SecureString $adminPassword -AsPlainText -Force
  New-Object Management.Automation.PSCredential($currentUser, $secure) | Export-Clixml -LiteralPath $CredentialFile
  if ((Import-Clixml -LiteralPath $CredentialFile).GetNetworkCredential().Password -cne $adminPassword) {
    throw "No se pudo guardar la clave nueva en $CredentialFile."
  }
  $quotedUser = '"' + $currentUser.Replace('"', '""') + '"'
  Invoke-Sql $currentUser $currentPassword "ALTER ROLE $quotedUser PASSWORD '$adminPassword';" | Out-Null
} catch {
  Remove-Item -LiteralPath $pendingEnv, $CredentialFile -Force -ErrorAction SilentlyContinue
  throw
}
try {
  Move-Item -LiteralPath $pendingEnv -Destination $EnvFile -Force
} catch {
  $restore = $currentPassword.Replace("'", "''")
  Invoke-Sql $currentUser $adminPassword "ALTER ROLE $quotedUser PASSWORD '$restore';" | Out-Null
  Remove-Item -LiteralPath $pendingEnv, $CredentialFile -Force -ErrorAction SilentlyContinue
  throw
}

Write-Output "Listo: la API usará '$RoleName', sin permisos sobre el resto del servidor."
Write-Output "Clave de '$currentUser' guardada para esta cuenta de Windows en $CredentialFile"
Write-Output "Enciende el servidor local y comprueba que inicie."
