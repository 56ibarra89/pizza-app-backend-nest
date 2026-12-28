# Guarda la llave de Cloudflare R2 para la copia cifrada de los respaldos.
#
# La pide en pantalla y la deja en -CredentialFile, cifrada por Windows para esta cuenta.
# No muestra las claves ni cambia .env. Pasos completos: docs/SEGURIDAD_LOCAL.md
param(
  [string]$CredentialFile = "$env:LOCALAPPDATA\PizzaToGo\respaldos-nube.dpapi"
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Security

$account = (Read-Host "Account ID de Cloudflare").Trim()
if ($account -notmatch '^[0-9a-fA-F]{32}$') { throw "El Account ID tiene 32 letras y números." }
$bucket = (Read-Host "Nombre del cubo de respaldos").Trim()
if ($bucket -cnotmatch '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$') { throw "Nombre de cubo no válido." }
$accessKey = (Read-Host "Access Key ID").Trim()
$secure = Read-Host "Secret Access Key (no se muestra)" -AsSecureString
$secret = (New-Object Net.NetworkCredential("", $secure)).Password.Trim()
if (-not $accessKey -or -not $secret) { throw "Faltan datos de la llave." }

$json = [ordered]@{
  R2_ACCOUNT_ID        = $account
  R2_BUCKET_NAME       = $bucket
  R2_ACCESS_KEY_ID     = $accessKey
  R2_SECRET_ACCESS_KEY = $secret
} | ConvertTo-Json -Compress
$protected = [Security.Cryptography.ProtectedData]::Protect(
  [Text.Encoding]::UTF8.GetBytes($json), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)

New-Item -ItemType Directory -Force (Split-Path -Parent $CredentialFile) | Out-Null
[IO.File]::WriteAllBytes($CredentialFile, $protected)

Write-Host "Llave guardada. Agrega esta línea a .env y reinicia la API:"
Write-Host "BACKUP_R2_CREDENTIAL_FILE=`"$($CredentialFile.Replace('\', '/'))`""
