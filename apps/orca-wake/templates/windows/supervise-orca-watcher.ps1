[CmdletBinding()]
param(
    [string]$ConfigPath = (Join-Path $PSScriptRoot 'orca-watcher.local.json')
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
    throw "Watcher config not found: $ConfigPath"
}

$configPathFull = [IO.Path]::GetFullPath($ConfigPath)
$localRoot = Split-Path -Parent $configPathFull
$runner = Join-Path $localRoot 'start-orca-watcher.ps1'
if (-not (Test-Path -LiteralPath $runner -PathType Leaf)) {
    throw "Watcher runner not found: $runner"
}

$config = Get-Content -LiteralPath $configPathFull -Raw | ConvertFrom-Json
if ($config.version -notin @(1, 2)) {
    throw "Unsupported watcher config version: $($config.version)"
}

$instanceName = $(if ($config.version -ge 2) { [string]$config.instance } else { 'default' })
if ($instanceName -notmatch '^[a-z0-9][a-z0-9-]{0,62}$') {
    throw 'Watcher config has an invalid instance name'
}
$workspace = [IO.Path]::GetFullPath([string]$config.orca.workspace)
$orcaBin = [string]$config.orca.bin
$pidPath = Join-Path $localRoot ([string]$config.watcher.pidFile)
$controllerStatePath = Join-Path $localRoot ([string]$config.supervisor.stateFile)
$supervisorLogPath = Join-Path $localRoot ([string]$config.supervisor.logFile)
$pollMs = [Math]::Max(1000, [int]$config.supervisor.pollMs)
$startupTimeoutMs = [Math]::Max(5000, [int]$config.supervisor.startupTimeoutMs)
$restartMax = [Math]::Max(1, [int]$config.supervisor.restartMax)
$restartWindowMs = [Math]::Max(60000, [int]$config.supervisor.restartWindowMs)
$heartbeatStaleMs = [Math]::Max(1000, [int]$config.watcher.heartbeatStaleMs)

function Write-SupervisorEvent {
    param([string]$Event, [hashtable]$Fields = @{})
    $record = [ordered]@{ event = $Event; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
    foreach ($key in $Fields.Keys) { $record[$key] = $Fields[$key] }
    Add-Content -LiteralPath $supervisorLogPath -Value ($record | ConvertTo-Json -Compress) -Encoding UTF8
}

function Read-JsonFile {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    try { return Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json }
    catch { return $null }
}

function ConvertFrom-OrcaJson {
    param([string]$Text)
    $start = $Text.IndexOf('{')
    if ($start -lt 0) { return $null }
    try { return $Text.Substring($start) | ConvertFrom-Json }
    catch { return $null }
}

function Get-WatcherHealth {
    $record = Read-JsonFile $pidPath
    if ($null -eq $record) { return @{ alive = $false; code = 'watcher_missing' } }
    $pidValue = 0
    if (-not [int]::TryParse([string]$record.pid, [ref]$pidValue) -or $pidValue -le 0) {
        return @{ alive = $false; code = 'watcher_record_invalid' }
    }
    $process = Get-Process -Id $pidValue -ErrorAction SilentlyContinue
    if ($null -eq $process) { return @{ alive = $false; code = 'watcher_stale_pid' } }
    $observedIdentity = "$pidValue`:win-ticks`:$($process.StartTime.ToUniversalTime().Ticks)"
    if (
        [string]$record.workspacePath -cne $workspace -or
        [string]$record.recipientHandle -cne [string]$config.relay.recipientHandle -or
        ($config.version -ge 2 -and [string]$record.instanceName -cne $instanceName) -or
        [string]$record.processIdentity -cne $observedIdentity
    ) {
        return @{ alive = $false; code = 'watcher_identity_mismatch'; pid = $pidValue }
    }
    $heartbeatAge = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [int64]$record.heartbeatAt
    if ($heartbeatAge -lt 0 -or $heartbeatAge -gt $heartbeatStaleMs) {
        return @{ alive = $false; code = 'watcher_stale_heartbeat'; pid = $pidValue }
    }
    return @{ alive = $true; code = 'alive'; pid = $pidValue }
}

function Read-ControllerState {
    $state = Read-JsonFile $controllerStatePath
    if ($null -ne $state -and $config.version -ge 2 -and [string]$state.instance -cne $instanceName) {
        throw "Controller state belongs to another watcher instance: $([string]$state.instance)"
    }
    $restarts = @()
    if ($null -ne $state -and $state.restarts -is [array]) {
        $restarts = @($state.restarts | ForEach-Object { [int64]$_ })
    }
    return @{ handle = $(if ($null -ne $state) { [string]$state.handle } else { '' }); restarts = $restarts }
}

function Write-ControllerState {
    param([string]$Handle, [array]$Restarts)
    $payload = [ordered]@{
        version = 1
        instance = $instanceName
        handle = $Handle
        workspace = $workspace
        restarts = @($Restarts)
        updatedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }
    Set-Content -LiteralPath $controllerStatePath -Value ($payload | ConvertTo-Json) -Encoding UTF8
}

function Test-ControllerTerminal {
    param([string]$Handle)
    if ([string]::IsNullOrWhiteSpace($Handle)) { return $false }
    $raw = (& $orcaBin terminal show --terminal $Handle --json 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) { return $false }
    $parsed = ConvertFrom-OrcaJson $raw
    $terminal = $parsed.result.terminal
    return $null -ne $terminal -and
        $terminal.handle -ceq $Handle -and
        [bool]$terminal.connected -and
        ([IO.Path]::GetFullPath([string]$terminal.worktreePath) -ceq $workspace)
}

function Stop-OwnedController {
    param([string]$Handle)
    if (-not (Test-ControllerTerminal $Handle)) { return }
    & $orcaBin terminal close --terminal $Handle --json *> $null
    Write-SupervisorEvent 'controller-closed' @{ handle = $Handle; accepted = ($LASTEXITCODE -eq 0) }
}

function ConvertTo-MsysCommandArgument {
    param([string]$Value)
    # Orca terminal create enters the command through the workspace's
    # configured shell (MSYS/Bash on the supported Windows host), not through
    # a PowerShell parser. Use forward slashes and POSIX single-quote escaping
    # so spaces and apostrophes in machine-specific paths stay one argument.
    $portable = $Value.Replace('\', '/')
    if ($portable -match '^([A-Za-z]):/(.*)$') {
        $portable = '/' + $Matches[1].ToLowerInvariant() + '/' + $Matches[2]
    }
    return "'" + $portable.Replace("'", "'`"'`"'") + "'"
}

function Start-ControllerTerminal {
    $powerShell = (Get-Process -Id $PID).Path
    $controllerCommand = @(
        (ConvertTo-MsysCommandArgument $powerShell),
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        (ConvertTo-MsysCommandArgument $runner),
        '-Mode',
        'Watch',
        '-ConfigPath',
        (ConvertTo-MsysCommandArgument $configPathFull)
    ) -join ' '
    $raw = (& $orcaBin terminal create `
        --worktree "path:$workspace" `
        --title "KANSO Relay watcher controller [$instanceName]" `
        --command $controllerCommand `
        --json 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) { throw 'Orca controller terminal creation failed' }
    $parsed = ConvertFrom-OrcaJson $raw
    $handle = [string]$parsed.result.terminal.handle
    if ([string]::IsNullOrWhiteSpace($handle)) {
        $handle = [string]$parsed.result.handle
    }
    if ($handle -notmatch '^term_[A-Za-z0-9_-]+$') {
        throw 'Orca controller terminal receipt has no valid handle'
    }
    return $handle
}

New-Item -ItemType Directory -Path $localRoot -Force | Out-Null
Write-SupervisorEvent 'supervisor-started' @{ instance = $instanceName }

while ($true) {
    $health = Get-WatcherHealth
    if ($health.alive) {
        Start-Sleep -Milliseconds $pollMs
        continue
    }

    $state = Read-ControllerState
    Stop-OwnedController $state.handle

    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $recent = @($state.restarts | Where-Object { $now - $_ -lt $restartWindowMs })
    if ($recent.Count -ge $restartMax) {
        Write-ControllerState -Handle '' -Restarts $recent
        Write-SupervisorEvent 'restart-limit-reached' @{ code = $health.code; count = $recent.Count }
        throw 'Watcher restart limit reached; operator reconciliation required'
    }

    $delaySeconds = [Math]::Min(120, 5 * [Math]::Pow(2, $recent.Count))
    Write-SupervisorEvent 'restart-scheduled' @{ code = $health.code; delaySeconds = $delaySeconds; count = $recent.Count }
    Start-Sleep -Seconds $delaySeconds

    try {
        $handle = Start-ControllerTerminal
        $recent = @($recent) + $now
        Write-ControllerState -Handle $handle -Restarts $recent
        Write-SupervisorEvent 'controller-started' @{ handle = $handle; count = $recent.Count }
    }
    catch {
        $recent = @($recent) + $now
        Write-ControllerState -Handle '' -Restarts $recent
        Write-SupervisorEvent 'controller-start-failed' @{ code = 'orca_controller_launch_failed'; count = $recent.Count }
        Start-Sleep -Milliseconds $pollMs
        continue
    }

    $deadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $startupTimeoutMs
    $ready = $false
    while ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $deadline) {
        Start-Sleep -Seconds 1
        if ((Get-WatcherHealth).alive) { $ready = $true; break }
    }
    Write-SupervisorEvent $(if ($ready) { 'watcher-ready' } else { 'watcher-start-unverified' }) @{ handle = $handle }
}
