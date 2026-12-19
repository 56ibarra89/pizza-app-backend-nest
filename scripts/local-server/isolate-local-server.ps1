[CmdletBinding()]
param(
    [ValidateSet("Status", "Fence", "StartInRecovery")]
    [string]$Action = "Status",

    [string]$BackendRoot = "",
    [string]$ApiBaseUrl = "http://127.0.0.1:3000",
    [string]$ServiceName = "PizzaToGoBackend",
    [string]$AuthorizedBy = $env:USERNAME,
    [string]$Reason = "Aislamiento controlado del servidor local para contingencia"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if (-not $BackendRoot -or $BackendRoot.Trim() -eq "") {
    $BackendRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
}

$FenceFilePath = if ($env:POS_ISOLATION_FENCE_FILE -and $env:POS_ISOLATION_FENCE_FILE.Trim() -ne "") {
    [System.IO.Path]::GetFullPath($env:POS_ISOLATION_FENCE_FILE)
} else {
    Join-Path $BackendRoot ".pos-write-authority-fence.json"
}

function Test-IsElevated {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Write-FenceJson {
    param(
        [string]$Mode,
        [string]$FenceToken,
        [AllowNull()]$FinalSequence = $null
    )
    $payload = [ordered]@{
        locked                 = $true
        mode                   = $Mode
        fenceToken             = $FenceToken
        fencedAt               = (Get-Date).ToUniversalTime().ToString("o")
        authorizedBy           = $AuthorizedBy
        reason                 = $Reason
        finalCommittedSequence = $FinalSequence
    }
    $dir = Split-Path -Parent $FenceFilePath
    if (-not (Test-Path $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $payload | ConvertTo-Json -Depth 5 | Set-Content -Path $FenceFilePath -Encoding UTF8
    return $payload
}

if ($Action -eq "Status") {
    Write-Host "=== Estado de aislamiento local del POS ===" -ForegroundColor Cyan
    if (Test-Path $FenceFilePath) {
        Write-Host "Archivo de bloqueo ACTIVO: $FenceFilePath" -ForegroundColor Yellow
        Get-Content $FenceFilePath | Write-Host
    } else {
        Write-Host "Archivo de bloqueo: No presente ($FenceFilePath)" -ForegroundColor Green
    }

    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($null -ne $svc) {
        Write-Host "Servicio Windows [$ServiceName]: Status=$($svc.Status), StartType=$($svc.StartType)"
    } else {
        Write-Host "Servicio Windows [$ServiceName]: No registrado en este equipo."
    }
    exit 0
}

if ($Action -eq "Fence") {
    Write-Host "Aislando servidor local y retirando autoridad de escritura..." -ForegroundColor Yellow
    $fenceToken = "fence-" + [guid]::NewGuid().ToString()
    $finalSeq = $null

    if ($env:POS_ADMIN_TOKEN -and $env:POS_ADMIN_TOKEN.Trim() -ne "") {
        try {
            $headers = @{
                "Authorization" = "Bearer $($env:POS_ADMIN_TOKEN.Trim())"
                "Content-Type"  = "application/json"
            }
            $body = @{ reason = $Reason } | ConvertTo-Json
            $resp = Invoke-RestMethod -Method Post -Uri "$($ApiBaseUrl.TrimEnd('/'))/contingency/fence-local" -Headers $headers -Body $body -TimeoutSec 15
            if ($resp.snapshot -and $resp.snapshot.fenceToken) {
                $fenceToken = $resp.snapshot.fenceToken
            }
            $finalSeq = $resp.finalCommittedSequence
            Write-Host "API local drenada y bloqueada limpiamente. Última secuencia local: $finalSeq" -ForegroundColor Green
        } catch {
            Write-Warning "La API local no respondió al drenaje HTTP ($($_.Exception.Message)). Aplicando bloqueo directo en disco y servicio."
        }
    }

    $written = Write-FenceJson -Mode "fenced_isolated" -FenceToken $fenceToken -FinalSequence $finalSeq
    Write-Host "Bloqueo persistente guardado en disco: $FenceFilePath" -ForegroundColor Green
    Write-Host "FENCE_TOKEN=$($written.fenceToken)" -ForegroundColor Cyan

    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($null -ne $svc) {
        if (Test-IsElevated) {
            if ($svc.Status -ne "Stopped") {
                Stop-Service -Name $ServiceName -Force
            }
            Set-Service -Name $ServiceName -StartupType Disabled
            Write-Host "Servicio [$ServiceName] detenido y con arranque deshabilitado (StartupType=Disabled)." -ForegroundColor Green
        } else {
            Write-Warning "Ejecuta PowerShell como Administrador para detener y deshabilitar también el servicio Windows [$ServiceName]."
        }
    }
    exit 0
}

if ($Action -eq "StartInRecovery") {
    $existingToken = "recovery-" + [guid]::NewGuid().ToString()
    if (Test-Path $FenceFilePath) {
        try {
            $prev = Get-Content $FenceFilePath -Raw | ConvertFrom-Json
            if ($prev.fenceToken) { $existingToken = $prev.fenceToken }
        } catch {}
    }

    $null = Write-FenceJson -Mode "recovery" -FenceToken $existingToken
    Write-Host "Archivo de bloqueo fijado en modo 'recovery' (rechaza escrituras de terminales): $FenceFilePath" -ForegroundColor Yellow

    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($null -ne $svc -and (Test-IsElevated)) {
        Set-Service -Name $ServiceName -StartupType Automatic
        Start-Service -Name $ServiceName
        Write-Host "Servicio [$ServiceName] iniciado en modo recuperación bloqueado." -ForegroundColor Green
    }
    exit 0
}
