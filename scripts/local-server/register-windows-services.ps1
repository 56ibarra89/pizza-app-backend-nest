param(
  [string]$BackendDir = "",
  [int]$ApiPort = 3000,
  [string]$AuthorizedRemoteAddresses = "LocalSubnet",
  [string]$TaskName = "PizzaPosBackendApi",
  [string]$ServiceUser = "SYSTEM",
  [switch]$Apply
)

$ErrorActionPreference = "Stop"

$resolvedBackendDir = if ($BackendDir) {
  (Resolve-Path $BackendDir).Path
} else {
  (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
}

$mainEntry = Join-Path $resolvedBackendDir "dist\main.js"
$envFile = Join-Path $resolvedBackendDir ".env"
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
$nodePath = if ($nodeCmd) { $nodeCmd.Source } else { "node.exe" }
$firewallRuleName = "${TaskName}-TCP-${ApiPort}"

Write-Output "=== Configuración de arranque automático del servidor local POS ==="
Write-Output "Modo: $(if ($Apply) { 'APLICAR CAMBIOS' } else { 'VISTA PREVIA (añade -Apply como Administrador para ejecutar)' })"
Write-Output "Directorio API : $resolvedBackendDir"
Write-Output "Binario Node   : $nodePath"
Write-Output "Entrada prod   : $mainEntry"
Write-Output "Archivo .env   : $envFile ($(if (Test-Path $envFile) { 'presente' } else { 'NO ENCONTRADO' }))"
Write-Output "Tarea arranque : $TaskName (Usuario: $ServiceUser)"
Write-Output "Regla Firewall : $firewallRuleName (Puerto TCP $ApiPort -> $AuthorizedRemoteAddresses)"
Write-Output ""

$pgServices = Get-Service -Name "postgresql*" -ErrorAction SilentlyContinue
if ($pgServices) {
  foreach ($svc in $pgServices) {
    Write-Output "Servicio PostgreSQL detectado: $($svc.Name) (Estado actual: $($svc.Status), Inicio: $($svc.StartType))"
  }
} else {
  Write-Warning "No se detectó ningún servicio Windows 'postgresql*'. Instala PostgreSQL antes de aplicar."
}

if (-not $Apply) {
  Write-Output ""
  Write-Output "Acciones que se aplicarán con -Apply:"
  Write-Output "  1. Desactivar suspensión automática en corriente alterna (powercfg /change standby-timeout-ac 0)."
  Write-Output "  2. Configurar el servicio PostgreSQL en inicio Automático e iniciarlo si está detenido."
  Write-Output "  3. Registrar la tarea de arranque '$TaskName' al encender Windows (sin requerir sesión interactiva), con reintento automático."
  Write-Output "  4. Habilitar regla entrante de Windows Firewall '$firewallRuleName' sólo para '$AuthorizedRemoteAddresses' en TCP $ApiPort."
  Write-Output "  5. Verificar que no existan reglas entrantes abiertas en Firewall para PostgreSQL (TCP 5432)."
  exit 0
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw "Ejecuta PowerShell como Administrador para usar -Apply."
}

if (-not (Test-Path $mainEntry)) {
  throw "No existe $mainEntry. Ejecuta 'npm run build' antes de registrar el servicio."
}
if (-not (Test-Path $envFile)) {
  throw "No existe $envFile. Configura las variables de producción fuera de Git antes de registrar el arranque."
}

# 1. Evitar suspensión automática en corriente alterna
powercfg /change standby-timeout-ac 0 | Out-Null
Write-Output "[OK] Suspensión automática en corriente alterna desactivada."

# 2. Asegurar PostgreSQL en inicio automático
if (-not $pgServices) {
  throw "No se encontró servicio PostgreSQL instalado."
}
foreach ($svc in $pgServices) {
  Set-Service -Name $svc.Name -StartupType Automatic
  if ($svc.Status -ne "Running") {
    Start-Service -Name $svc.Name
  }
  Write-Output "[OK] Servicio $($svc.Name) configurado en Automatic y en ejecución."
}

# 3. Registrar tarea de sistema al arranque (sin requerir inicio de sesión en Windows)
$action = New-ScheduledTaskAction -Execute $nodePath -Argument "`"$mainEntry`"" -WorkingDirectory $resolvedBackendDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1)
$taskPrincipal = New-ScheduledTaskPrincipal -UserId $ServiceUser -LogonType ServiceAccount -RunLevel Highest

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Principal $taskPrincipal `
  -Description "API local NestJS del punto de venta (arranque automático sin sesión interactiva)" `
  -Force | Out-Null

Start-ScheduledTask -TaskName $TaskName
Write-Output "[OK] Tarea '$TaskName' registrada e iniciada."

# 4. Regla de Firewall para la red autorizada
$existingRule = Get-NetFirewallRule -DisplayName $firewallRuleName -ErrorAction SilentlyContinue
if ($existingRule) {
  Remove-NetFirewallRule -DisplayName $firewallRuleName
}
$remoteAddressList = $AuthorizedRemoteAddresses.Split(",") | ForEach-Object { $_.Trim() } | Where-Object { $_ }
New-NetFirewallRule `
  -DisplayName $firewallRuleName `
  -Direction Inbound `
  -Action Allow `
  -Protocol TCP `
  -LocalPort $ApiPort `
  -RemoteAddress $remoteAddressList `
  -Profile Private,Domain | Out-Null
Write-Output "[OK] Regla de Firewall '$firewallRuleName' aplicada en TCP $ApiPort para: $($remoteAddressList -join ', ')."

# 5. Comprobar reglas entrantes en puerto 5432
$pgPortFilters = Get-NetFirewallPortFilter -Protocol TCP -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -eq "5432" }
foreach ($pf in $pgPortFilters) {
  $rule = Get-NetFirewallRule -AssociatedNetFirewallPortFilter $pf -ErrorAction SilentlyContinue |
    Where-Object { $_.Enabled -eq "True" -and $_.Direction -eq "Inbound" -and $_.Action -eq "Allow" }
  if ($rule) {
    Write-Warning "Se detectó regla entrante habilitada en TCP 5432 ('$($rule.DisplayName)'). Deshabilítala si PostgreSQL sólo debe ser accesible localmente."
  }
}

Write-Output "Configuración finalizada. Ejecuta check-local-server-readiness.ps1 para validar /health/ready."
