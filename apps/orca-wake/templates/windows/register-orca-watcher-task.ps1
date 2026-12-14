[CmdletBinding(SupportsShouldProcess)]
param(
    [string]$ConfigPath = (Join-Path $PSScriptRoot 'orca-watcher.local.json'),
    [string]$TaskName = 'KANSO Relay Orca Watcher',
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
    throw "Watcher config not found: $ConfigPath"
}

$runner = Join-Path (Split-Path -Parent $ConfigPath) 'start-orca-watcher.ps1'
if (-not (Test-Path -LiteralPath $runner -PathType Leaf)) {
    throw "Watcher runner not found: $runner"
}

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing -and -not $Force) {
    throw "Scheduled Task already exists: $TaskName (use -Force to replace it)"
}

$powerShell = (Get-Process -Id $PID).Path
$arguments = "-NoProfile -NonInteractive -File `"$runner`" -Mode Watch -ConfigPath `"$ConfigPath`""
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
