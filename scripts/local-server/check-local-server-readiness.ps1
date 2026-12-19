param(
  [string]$ApiUrl = "http://127.0.0.1:3000",
  [string]$BackupDir = "",
  [int]$MinFreeGb = 10,
  [int]$PostgresPort = 5432,
  [switch]$Strict
)

$ErrorActionPreference = "Continue"
$results = New-Object System.Collections.Generic.List[object]

function Add-Check {
  param(
    [string]$Area,
    [ValidateSet("OK", "WARN", "FAIL")]
    [string]$Status,
    [string]$Detail
  )
  $results.Add([pscustomobject]@{
    Area   = $Area
    Status = $Status
    Detail = $Detail
  })
}

# 1. Windows y soporte
try {
  $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
  $caption = $os.Caption
  $build = [int]$os.BuildNumber
  if ($caption -match "Windows 10" -and $caption -notmatch "LTSC") {
    Add-Check -Area "Windows" -Status "WARN" -Detail "$caption (Build $build). El soporte regular de Windows 10 22H2 terminó; usa Windows 11 Pro o Windows Server con soporte activo."
  } elseif ($build -ge 20348) {
    Add-Check -Area "Windows" -Status "OK" -Detail "$caption (Build $build)."
  } else {
    Add-Check -Area "Windows" -Status "WARN" -Detail "$caption (Build $build). Verifica vigencia de soporte y licencia."
  }
} catch {
  Add-Check -Area "Windows" -Status "WARN" -Detail "No se pudo consultar Win32_OperatingSystem: $($_.Exception.Message)"
}

# 2. Suspensión automática en corriente alterna (AC)
try {
  $standbyLine = powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE 2>$null |
    Select-String -Pattern "Current AC Power Setting Index|Índice actual de configuración de energía de CA" |
    Select-Object -First 1
  if ($standbyLine -and $standbyLine.Line -match "0x([0-9a-fA-F]+)") {
    $acSleepSeconds = [Convert]::ToInt32($Matches[1], 16)
    if ($acSleepSeconds -eq 0) {
      Add-Check -Area "Energía" -Status "OK" -Detail "Suspensión automática en corriente alterna desactivada (0 s)."
    } else {
      Add-Check -Area "Energía" -Status "WARN" -Detail "Suspensión en CA configurada en $acSleepSeconds s. Ejecuta 'powercfg /change standby-timeout-ac 0'."
    }
  } else {
    Add-Check -Area "Energía" -Status "WARN" -Detail "No se pudo verificar el tiempo de suspensión en corriente alterna."
  }
} catch {
  Add-Check -Area "Energía" -Status "WARN" -Detail "Error consultando plan de energía: $($_.Exception.Message)"
}

# 3. Espacio libre en disco
$backendRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$resolvedBackupDir = if ($BackupDir) { $BackupDir } else { Join-Path $backendRoot "storage\backups" }
$driveRoot = [System.IO.Path]::GetPathRoot([System.IO.Path]::GetFullPath($resolvedBackupDir))
try {
  $drive = Get-PSDrive -Name ($driveRoot.TrimEnd(":\")) -ErrorAction Stop
  $freeGb = [math]::Round($drive.Free / 1GB, 2)
  $totalGb = [math]::Round(($drive.Used + $drive.Free) / 1GB, 2)
  if ($freeGb -lt $MinFreeGb) {
    Add-Check -Area "Disco ($driveRoot)" -Status "FAIL" -Detail "Espacio libre insuficiente: $freeGb GB libres de $totalGb GB (mínimo recomendado: $MinFreeGb GB)."
  } else {
    Add-Check -Area "Disco ($driveRoot)" -Status "OK" -Detail "$freeGb GB libres de $totalGb GB para base y respaldos ($resolvedBackupDir)."
  }
} catch {
  Add-Check -Area "Disco" -Status "WARN" -Detail "No se pudo medir espacio en ${driveRoot}: $($_.Exception.Message)"
}

# 4. Red cableada e IPv4
try {
  $upAdapters = Get-NetAdapter -ErrorAction Stop | Where-Object { $_.Status -eq "Up" }
  $wired = $upAdapters | Where-Object { $_.PhysicalMediaType -match "802\.3|Ethernet" -or $_.Name -match "Ethernet" }
  if ($wired) {
    $ifIndexes = $wired | Select-Object -ExpandProperty ifIndex
    $ips = Get-NetIPAddress -InterfaceIndex $ifIndexes -AddressFamily IPv4 -ErrorAction SilentlyContinue |
      Where-Object { $_.IPAddress -notlike "169.254.*" }
    $ipSummary = ($ips | ForEach-Object { "$($_.IPAddress) ($($_.PrefixOrigin))" }) -join ", "
    Add-Check -Area "Red LAN" -Status "OK" -Detail "Adaptador por cable activo: $ipSummary. Verifica reserva DHCP en el router."
  } elseif ($upAdapters) {
    Add-Check -Area "Red LAN" -Status "WARN" -Detail "Sin enlace Ethernet detectado; adaptadores activos: $(($upAdapters | Select-Object -ExpandProperty Name) -join ', '). Conecta el servidor por cable."
  } else {
    Add-Check -Area "Red LAN" -Status "FAIL" -Detail "No se detectaron adaptadores de red activos."
  }
} catch {
  Add-Check -Area "Red LAN" -Status "WARN" -Detail "No se pudo inspeccionar adaptadores de red: $($_.Exception.Message)"
}

# 5. Servicio PostgreSQL, exposición de puerto y binarios pg_dump / psql
$pgServices = Get-Service -Name "postgresql*" -ErrorAction SilentlyContinue
if (-not $pgServices) {
  Add-Check -Area "PostgreSQL" -Status "FAIL" -Detail "No se encontró servicio de Windows 'postgresql*'."
} else {
  foreach ($svc in $pgServices) {
    $statusLevel = if ($svc.Status -eq "Running" -and $svc.StartType -eq "Automatic") { "OK" } else { "FAIL" }
    Add-Check -Area "PostgreSQL ($($svc.Name))" -Status $statusLevel -Detail "Estado: $($svc.Status), Inicio: $($svc.StartType)."
  }
}

try {
  $pgListeners = Get-NetTCPConnection -LocalPort $PostgresPort -State Listen -ErrorAction SilentlyContinue
  if ($pgListeners) {
    $exposed = $pgListeners | Where-Object { $_.LocalAddress -notin @("127.0.0.1", "::1") }
    if ($exposed) {
      $addrs = ($exposed | Select-Object -ExpandProperty LocalAddress -Unique) -join ", "
      Add-Check -Area "Exposición PostgreSQL" -Status "WARN" -Detail "Puerto $PostgresPort escucha en $addrs. Restringe listen_addresses='localhost' en postgresql.conf para mantenerlo solo local."
    } else {
      Add-Check -Area "Exposición PostgreSQL" -Status "OK" -Detail "Puerto $PostgresPort restringido a loopback local."
    }
  }
} catch {
  # Get-NetTCPConnection puede no devolver filas si PostgreSQL usa otro puerto
}

$pgBinFound = @()
foreach ($bin in @("pg_dump.exe", "psql.exe")) {
  $cmd = Get-Command $bin -ErrorAction SilentlyContinue
  if ($cmd) {
    $pgBinFound += "$bin ($($cmd.Source))"
    continue
  }
  $candidates = Get-ChildItem -Path "C:\Program Files\PostgreSQL\*\bin\$bin" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($candidates) {
    $pgBinFound += "$bin ($($candidates.FullName))"
  }
}
if ($pgBinFound.Count -eq 2) {
  Add-Check -Area "Herramientas SQL" -Status "OK" -Detail ($pgBinFound -join " | ")
} else {
  Add-Check -Area "Herramientas SQL" -Status "FAIL" -Detail "Faltan binarios pg_dump.exe y/o psql.exe para respaldos y restauración."
}

# 6. Tarea / servicio de arranque de API y /health/ready
$apiTask = Get-ScheduledTask -TaskName "PizzaPosBackendApi" -ErrorAction SilentlyContinue
if ($apiTask) {
  Add-Check -Area "Arranque API" -Status "OK" -Detail "Tarea programada PizzaPosBackendApi registrada (Estado: $($apiTask.State))."
} else {
  Add-Check -Area "Arranque API" -Status "WARN" -Detail "Aún no está registrada la tarea de arranque 'PizzaPosBackendApi' (usa register-windows-services.ps1)."
}

$readyUrl = ($ApiUrl.TrimEnd("/")) + "/health/ready"
try {
  $response = Invoke-RestMethod -Uri $readyUrl -Method Get -TimeoutSec 5 -ErrorAction Stop
  if ($response.status -eq "ok" -and $response.database -eq "up") {
    Add-Check -Area "Salud API" -Status "OK" -Detail "$readyUrl respondió status=ok, database=up."
  } else {
    Add-Check -Area "Salud API" -Status "FAIL" -Detail "$readyUrl devolvió respuesta inesperada: $($response | ConvertTo-Json -Compress)"
  }
} catch {
  Add-Check -Area "Salud API" -Status "FAIL" -Detail "No se pudo conectar a ${readyUrl}: $($_.Exception.Message)"
}

Write-Output ""
Write-Output "=== Inventario y verificación del servidor local POS ==="
$results | Format-Table -AutoSize

$failCount = @($results | Where-Object { $_.Status -eq "FAIL" }).Count
$warnCount = @($results | Where-Object { $_.Status -eq "WARN" }).Count
Write-Output "Resumen: $($results.Count) comprobaciones ($failCount fallos, $warnCount advertencias)."

if ($Strict -and $failCount -gt 0) {
  exit 1
}
