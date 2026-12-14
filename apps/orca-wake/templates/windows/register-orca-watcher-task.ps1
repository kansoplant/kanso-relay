[CmdletBinding(SupportsShouldProcess)]
param(
    [string]$ConfigPath = (Join-Path $PSScriptRoot 'orca-watcher.local.json'),
    [string]$TaskName = '',
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
    throw "Watcher config not found: $ConfigPath"
}

$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$instanceName = [string]$config.instance
if ($config.version -ge 2 -and $instanceName -notmatch '^[a-z0-9][a-z0-9-]{0,62}$') {
    throw 'Watcher config has an invalid instance name'
}
if ([string]::IsNullOrWhiteSpace($TaskName)) {
    $TaskName = $(
        if ($instanceName) { "KANSO Relay Orca Watcher - $instanceName" }
        else { 'KANSO Relay Orca Watcher' }
    )
}

$supervisor = Join-Path (Split-Path -Parent $ConfigPath) 'supervise-orca-watcher.ps1'
if (-not (Test-Path -LiteralPath $supervisor -PathType Leaf)) {
    throw "Watcher supervisor not found: $supervisor"
}

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing -and -not $Force) {
    throw "Scheduled Task already exists: $TaskName (use -Force to replace it)"
}

$powerShell = (Get-Process -Id $PID).Path
$arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$supervisor`" -ConfigPath `"$ConfigPath`""
$action = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments
$trigger = New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
$settings = New-ScheduledTaskSettingsSet `
    -MultipleInstances IgnoreNew `
    -RestartCount 5 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal `
    -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) `
    -LogonType Interactive `
    -RunLevel Limited

if ($PSCmdlet.ShouldProcess($TaskName, 'Register logon watcher Scheduled Task')) {
    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $action `
        -Trigger $trigger `
        -Settings $settings `
        -Principal $principal `
        -Force:$Force | Out-Null
    Write-Output "Registered Scheduled Task: $TaskName"
}
