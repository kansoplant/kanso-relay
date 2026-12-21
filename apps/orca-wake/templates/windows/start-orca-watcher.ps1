[CmdletBinding()]
param(
    [ValidateSet('Watch', 'Diagnose', 'Probe', 'Precheck')]
    [string]$Mode = 'Watch',
    [string]$ConfigPath = (Join-Path $PSScriptRoot 'orca-watcher.local.json')
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
    throw "Watcher config not found: $ConfigPath"
}

$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
if ($config.version -notin @(1, 2)) {
    throw "Unsupported watcher config version: $($config.version)"
}

$workspace = [IO.Path]::GetFullPath([string]$config.orca.workspace)
$adapterWorkspace = $(
    if ($config.version -ge 2) { [IO.Path]::GetFullPath([string]$config.adapter.workspace) }
    else { $workspace }
)
$entryPoint = Join-Path $adapterWorkspace 'apps\orca-wake\bin\orca-wake.mjs'
if (-not (Test-Path -LiteralPath $entryPoint -PathType Leaf)) {
    throw "Orca watcher entry point not found: $entryPoint"
}
if (-not [string]$config.relay.recipientHandle) {
    throw 'relay.recipientHandle is required'
}

function Set-OptionalEnvironmentValue {
    param([string]$Name, [AllowEmptyString()][string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) {
        Remove-Item "Env:$Name" -ErrorAction SilentlyContinue
    }
    else {
        Set-Item "Env:$Name" $Value
    }
}

$localRoot = Split-Path -Parent ([IO.Path]::GetFullPath($ConfigPath))
$watcher = $config.watcher

$env:KANSO_RELAY_URL = [string]$config.relay.url
$env:ORCA_RECIPIENT_HANDLE = [string]$config.relay.recipientHandle
$env:ORCA_BIN = [string]$config.orca.bin
$env:ORCA_WORKSPACE = $workspace
Set-OptionalEnvironmentValue 'WAKE_INSTANCE_NAME' ([string]$config.instance)
$env:AUTO_LAUNCH_ENABLED = ([bool]$config.pool.autoLaunchEnabled).ToString().ToLowerInvariant()
$env:KANSO_POOL_URL = [string]$config.pool.url
$env:CODEX_TK_BIN = [string]$config.pool.codexTkBin
$env:POOL_LEASE_TTL_SECONDS = [string]$config.pool.leaseTtlSeconds
$env:WAKE_POLL_MS = [string]$watcher.pollMs
$env:WAKE_COOLDOWN_MS = [string]$watcher.cooldownMs
$env:WAKE_GRACE_MS = [string]$watcher.graceMs
$env:WAKE_HEARTBEAT_STALE_MS = [string]$watcher.heartbeatStaleMs
$env:WAKE_STATE_PATH = Join-Path $localRoot ([string]$watcher.stateFile)
$env:WAKE_PID_PATH = Join-Path $localRoot ([string]$watcher.pidFile)
$env:WAKE_SESSION_STATE_PATH = Join-Path $localRoot ([string]$watcher.sessionFile)

Set-OptionalEnvironmentValue 'KANSO_RELAY_TOKEN_FILE' ([string]$config.relay.tokenFile)
Set-OptionalEnvironmentValue 'KANSO_POOL_TOKEN_FILE' ([string]$config.pool.tokenFile)
Set-OptionalEnvironmentValue 'ORCA_AGENT_SELECTOR' ([string]$config.orca.agentSelector)
Set-OptionalEnvironmentValue 'AUTO_LAUNCH_EXCLUDE_PROFILES' ([string]$config.pool.excludeProfiles)

if ($config.coordinator -and (([int]$config.coordinator.protocolVersion -ne 1) -or
    ([string]$config.coordinator.checkpointIndexFile -ne '.local/orca-checkpoints/coordinator-current.json'))) {
    throw 'Unsupported Coordinator handoff protocol/index; use the reviewed template'
}

$command = $Mode.ToLowerInvariant()
if ($Mode -eq 'Watch') {
    if ([string]::IsNullOrWhiteSpace($env:ORCA_TERMINAL_HANDLE)) {
        throw 'ORCA_TERMINAL_HANDLE is required: run Watch inside the Orca controller terminal, not directly from a headless Scheduled Task'
    }
    $logPath = Join-Path $localRoot ([string]$watcher.logFile)
    $errorLogPath = Join-Path $localRoot ([string]$watcher.errorLogFile)
    & node $entryPoint watch 1>> $logPath 2>> $errorLogPath
}
else {
    & node $entryPoint $command
}
exit $LASTEXITCODE
