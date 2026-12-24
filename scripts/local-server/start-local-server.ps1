# Enciende PostgreSQL y la API local, y vuelve a levantar la API si se cae.
#
#   -Action Register  Crea la tarea que lo ejecuta al iniciar sesión en Windows.
#   -Action Stop      Detiene la API y su vigilancia hasta el próximo inicio de sesión.
#                     El botón Finalizar de Windows no basta: deja la API encendida.
#   -Action Remove    Detiene y elimina la tarea.
#
# Stop y Remove no apagan PostgreSQL ni tocan los datos.
#
# Usa la sesión del usuario porque la credencial de fotos R2 está cifrada para él.
param(
  [ValidateSet("Run", "Register", "Stop", "Remove")]
  [string]$Action = "Run",
  [string]$NodePath = "",
  [string]$PgBinDir = "$env:LOCALAPPDATA\PizzaToGo\backend-dev\runtime\node_modules\@embedded-postgres\windows-x64\native\bin",
  [string]$PgDataDir = "$env:LOCALAPPDATA\PizzaToGo\pizza_app\data",
  [int]$PgPort = 5432,
  [int]$ApiPort = 3000,
  [string]$LogDir = "$env:LOCALAPPDATA\PizzaToGo\logs",
  [string]$TaskName = "PizzaPosBackendApi"
)

$ErrorActionPreference = "Stop"
$backendDir = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$pgCtl = Join-Path $PgBinDir "pg_ctl.exe"

if ($Action -in "Stop", "Remove") {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $processes = Get-CimInstance Win32_Process
  $supervisors = $processes | Where-Object {
    $_.Name -eq "powershell.exe" -and $_.ProcessId -ne $PID -and
    "$($_.CommandLine)".Contains($PSCommandPath) -and "$($_.CommandLine)".Contains("-ApiPort $ApiPort ")
  }
  foreach ($supervisor in $supervisors) {
    # Primero la vigilancia, para que no vuelva a levantar la API.
    Stop-Process -Id $supervisor.ProcessId -Force -ErrorAction SilentlyContinue
    $processes | Where-Object { $_.ParentProcessId -eq $supervisor.ProcessId -and $_.Name -eq "node.exe" } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  }
  Write-Output "Servidor local detenido."
  if ($Action -eq "Remove") {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "Tarea '$TaskName' eliminada."
  }
  exit 0
}

# Ruta real del ejecutable: los accesos de nvm cambian al cambiar de versión.
if (-not $NodePath) { $NodePath = & node.exe -p "process.execPath" }
foreach ($file in $NodePath, $pgCtl, (Join-Path $PgDataDir "PG_VERSION"), "$backendDir\dist\main.js", "$backendDir\.env") {
  if (-not (Test-Path -LiteralPath $file)) { throw "No existe $file" }
}

if ($Action -eq "Register") {
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  # conhost --headless evita que quede una ventana abierta en la sesión.
  $arguments = "--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned " +
    "-File `"$PSCommandPath`" -NodePath `"$NodePath`" -PgBinDir `"$PgBinDir`" -PgDataDir `"$PgDataDir`" " +
    "-PgPort $PgPort -ApiPort $ApiPort -LogDir `"$LogDir`""
  Register-ScheduledTask -TaskName $TaskName -Force `
    -Description "Base de datos y API local de Pizza To Go al iniciar sesión" `
    -Action (New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument $arguments -WorkingDirectory $backendDir) `
    -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) `
    -Principal (New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited) `
    -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
      -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
      -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)) | Out-Null
  Write-Output "Tarea '$TaskName' registrada para $user."
  exit 0
}

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Write-Log([string]$Message) {
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Message"
  Add-Content -LiteralPath (Join-Path $LogDir "servidor-$(Get-Date -Format 'yyyyMM').log") -Value $line -Encoding UTF8
}

function Test-Listening([int]$Port) {
  [bool](Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
}

function Start-Database {
  if (Test-Listening $PgPort) { return }
  $pgLog = Join-Path (Split-Path -Parent $PgDataDir) "postgres.log"
  # Consola propia: la base no debe cerrarse con la de este script.
  $process = Start-Process -FilePath $pgCtl -WindowStyle Hidden -PassThru `
    -ArgumentList "start -w -t 60 -D `"$PgDataDir`" -l `"$pgLog`" -o `"-p $PgPort`""
  $null = $process.Handle # Sin esto, PowerShell 5.1 no conserva el código de salida.
  $process.WaitForExit()
  if ($process.ExitCode -ne 0) { throw "PostgreSQL no inició (código $($process.ExitCode)). Revisa $pgLog" }
  Write-Log "PostgreSQL iniciado en el puerto $PgPort."
}

$firstInstance = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\PizzaToGo-$ApiPort", [ref]$firstInstance)
if (-not $firstInstance) {
  Write-Log "Ya hay un servidor local vigilando el puerto $ApiPort."
  exit 0
}

$env:NO_COLOR = "1" # Registros sin códigos de color.
Write-Log "Arranque del servidor local."
$waitingForPort = $false
while ($true) {
  $pause = 10
  try {
    if (Test-Listening $ApiPort) {
      # Otra API ya atiende, por ejemplo la de desarrollo: esperar sin competir.
      if (-not $waitingForPort) { Write-Log "El puerto $ApiPort está ocupado; se espera a que se libere." }
      $waitingForPort = $true
    } else {
      $waitingForPort = $false
      Start-Database
      Get-ChildItem -LiteralPath $LogDir -Filter "*.log" |
        Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } |
        Remove-Item -ErrorAction SilentlyContinue
      $started = Get-Date
      $apiLog = Join-Path $LogDir "api-$($started.ToString('yyyyMMdd-HHmmss'))"
      $api = Start-Process -FilePath $NodePath -NoNewWindow -PassThru -WorkingDirectory $backendDir `
        -ArgumentList "-r dotenv/config dist/main.js" `
        -RedirectStandardOutput "$apiLog.log" -RedirectStandardError "$apiLog.err.log"
      $null = $api.Handle
      Write-Log "API iniciada (proceso $($api.Id))."
      $api.WaitForExit()
      Write-Log "La API se detuvo (código $($api.ExitCode)); se reiniciará."
      # Si cae nada más arrancar, espaciar los intentos.
      if (((Get-Date) - $started).TotalSeconds -lt 60) { $pause = 60 }
    }
  } catch {
    Write-Log "ERROR: $($_.Exception.Message)"
    $pause = 60
  }
  Start-Sleep -Seconds $pause
}
