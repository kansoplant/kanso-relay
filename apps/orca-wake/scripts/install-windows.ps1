[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^[a-z0-9][a-z0-9-]{0,62}$')]
    [string]$InstanceName,
    [Parameter(Mandatory)]
    [string]$Workspace,
    [Parameter(Mandatory)]
    [ValidatePattern('^[a-z0-9][a-z0-9_-]{1,63}$')]
    [string]$RecipientHandle,
    [string]$RelayUrl = 'https://relay.cucmamxoi.com',
    [string]$RelayTokenFile = '',
    [string]$PoolTokenFile = '',
    [switch]$EnableAutoLaunch,
    [switch]$RegisterScheduledTask,
    [string]$TaskName = '',
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$workspacePath = [IO.Path]::GetFullPath($Workspace)
$adapterRoot = Split-Path -Parent $PSScriptRoot
$adapterWorkspace = [IO.Path]::GetFullPath((Join-Path $adapterRoot '..\..'))
$templateRoot = Join-Path $adapterRoot 'templates\windows'

if (-not (Test-Path -LiteralPath $workspacePath -PathType Container)) {
    throw "Workspace does not exist: $workspacePath"
}
if (-not (Test-Path -LiteralPath (Join-Path $adapterWorkspace 'apps\orca-wake\bin\orca-wake.mjs') -PathType Leaf)) {
    throw "Adapter workspace does not contain apps/orca-wake: $adapterWorkspace"
}

& git -C $adapterWorkspace check-ignore --quiet -- '.local/probe'
if ($LASTEXITCODE -ne 0) {
    throw 'Refusing to install: .local/ is not ignored by this repository'
}

function ConvertTo-JsonLiteral {
    param([AllowEmptyString()][string]$Value)
    return ($Value | ConvertTo-Json -Compress)
}

function Resolve-OptionalPath {
    param([AllowEmptyString()][string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) { return '' }
    return [IO.Path]::GetFullPath($Value)
}

$localRoot = Join-Path $adapterWorkspace ('.local\orca-wake\' + $InstanceName)
$configPath = Join-Path $localRoot 'orca-watcher.local.json'
$runnerPath = Join-Path $localRoot 'start-orca-watcher.ps1'
$supervisorPath = Join-Path $localRoot 'supervise-orca-watcher.ps1'
$taskInstallerPath = Join-Path $localRoot 'register-orca-watcher-task.ps1'
$operatorGuidePath = Join-Path $localRoot 'operator-guide.md'

if ((Test-Path -LiteralPath $configPath) -and -not $Force) {
    throw "Local watcher config already exists: $configPath (use -Force to replace it)"
}

$template = Get-Content -LiteralPath (Join-Path $templateRoot 'watcher.local.template.json') -Raw
$rendered = $template.Replace('"__WORKSPACE__"', (ConvertTo-JsonLiteral $workspacePath))
$rendered = $rendered.Replace('"__ADAPTER_WORKSPACE__"', (ConvertTo-JsonLiteral $adapterWorkspace))
$rendered = $rendered.Replace('"__INSTANCE_NAME__"', (ConvertTo-JsonLiteral $InstanceName))
$rendered = $rendered.Replace('"__RECIPIENT_HANDLE__"', (ConvertTo-JsonLiteral $RecipientHandle))
$rendered = $rendered.Replace('"__RELAY_URL__"', (ConvertTo-JsonLiteral $RelayUrl.TrimEnd('/')))
$rendered = $rendered.Replace('"__RELAY_TOKEN_FILE__"', (ConvertTo-JsonLiteral (Resolve-OptionalPath $RelayTokenFile)))
$rendered = $rendered.Replace('"__POOL_TOKEN_FILE__"', (ConvertTo-JsonLiteral (Resolve-OptionalPath $PoolTokenFile)))
$rendered = $rendered.Replace(
    '"autoLaunchEnabled": false',
    '"autoLaunchEnabled": ' + $EnableAutoLaunch.IsPresent.ToString().ToLowerInvariant()
)

$null = $rendered | ConvertFrom-Json

if ([string]::IsNullOrWhiteSpace($TaskName)) {
    $TaskName = "KANSO Relay Orca Watcher - $InstanceName"
}

if ($PSCmdlet.ShouldProcess($localRoot, 'Create local watcher configuration and scripts')) {
    & (Join-Path $PSScriptRoot 'install-coordinator.ps1') -Workspace $workspacePath `
        -RecipientHandle $RecipientHandle -RelayUrl $RelayUrl `
        -RelayTokenFile (Resolve-OptionalPath $RelayTokenFile) -Force:$Force
    New-Item -ItemType Directory -Path $localRoot -Force | Out-Null
    Set-Content -LiteralPath $configPath -Value $rendered -Encoding UTF8
    Copy-Item -LiteralPath (Join-Path $templateRoot 'start-orca-watcher.ps1') -Destination $runnerPath -Force
    Copy-Item -LiteralPath (Join-Path $templateRoot 'supervise-orca-watcher.ps1') -Destination $supervisorPath -Force
    Copy-Item -LiteralPath (Join-Path $templateRoot 'register-orca-watcher-task.ps1') -Destination $taskInstallerPath -Force
    Copy-Item -LiteralPath (Join-Path $templateRoot 'operator-guide.md') -Destination $operatorGuidePath -Force
    Copy-Item -LiteralPath (Join-Path $templateRoot 'coordinator-handoff.md') -Destination (Join-Path $localRoot 'coordinator-handoff.md') -Force
}

if ($RegisterScheduledTask) {
    if ($PSCmdlet.ShouldProcess($TaskName, 'Register watcher Scheduled Task')) {
        & $taskInstallerPath -ConfigPath $configPath -TaskName $TaskName -Force:$Force
    }
}

[pscustomobject]@{
    instanceName = $InstanceName
    adapterWorkspace = $adapterWorkspace
    targetWorkspace = $workspacePath
    taskName = $TaskName
    configPath = $configPath
    runnerPath = $runnerPath
    supervisorPath = $supervisorPath
    taskInstallerPath = $taskInstallerPath
    operatorGuidePath = $operatorGuidePath
    autoLaunchEnabled = $EnableAutoLaunch.IsPresent
    scheduledTaskRequested = $RegisterScheduledTask.IsPresent
    relayTokenSource = $(if ($RelayTokenFile) { 'file-reference' } else { 'inherited-environment' })
    poolTokenSource = $(if ($PoolTokenFile) { 'file-reference' } else { 'inherited-environment' })
} | ConvertTo-Json
