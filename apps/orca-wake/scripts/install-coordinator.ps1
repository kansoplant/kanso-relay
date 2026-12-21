[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][string]$Workspace,
    [Parameter(Mandatory)][string]$RecipientHandle,
    [Parameter(Mandatory)][string]$RelayUrl,
    [AllowEmptyString()][string]$RelayTokenFile = '',
    [switch]$Force
)
$ErrorActionPreference = 'Stop'
$target = [IO.Path]::GetFullPath($Workspace)
$source = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
$templates = Join-Path $source 'apps\orca-wake\templates\windows'
& git -C $target check-ignore --quiet -- '.local/probe'
if ($LASTEXITCODE -ne 0) { throw 'Target repository must ignore .local/ before installing Coordinator helpers' }

# Copy the full dependency closure, with no credentials or runtime state.
$files = @(
    'scripts/relay-agent.mjs', 'scripts/relay-send.mjs', 'scripts/coordinator-session.mjs',
    'apps/orca-wake/src/coordinator-store.mjs', 'apps/orca-wake/src/coordinator-checkpoint.mjs'
)
foreach ($file in $files) {
    $from = Join-Path $source $file
    $to = Join-Path $target $file
    if ($from -eq $to) { continue }
    if ((Test-Path -LiteralPath $to) -and -not $Force -and
        (Get-FileHash -LiteralPath $from).Hash -ne (Get-FileHash -LiteralPath $to).Hash) {
        throw "Existing helper differs: $file (review before using -Force)"
    }
}
$configPath = Join-Path $target '.local\relay-agent.local.json'
$policyPath = Join-Path $target 'config\relay-agent.json'
$agentsPath = Join-Path $target 'AGENTS.md'
$rules = Get-Content -LiteralPath (Join-Path $templates 'coordinator-agents.md') -Raw -Encoding UTF8
$agents = if (Test-Path -LiteralPath $agentsPath) { Get-Content -LiteralPath $agentsPath -Raw -Encoding UTF8 } else { '' }
# KANSO Relay already carries the complete normative rules. Other repositories
# receive an additive, marked section; existing unrelated instructions survive.
$hasRules = $agents.Contains('<!-- kanso-coordinator-protocol-v1 -->') -or
    ($agents.Contains('### Orca-managed coordinators and children') -and $agents.Contains('coordinator-session.mjs'))
$config = Get-Content -LiteralPath (Join-Path $templates 'relay-agent.local.template.json') -Raw -Encoding UTF8
$config = $config.Replace('"__RELAY_URL__"', ($RelayUrl.TrimEnd('/') | ConvertTo-Json -Compress))
$config = $config.Replace('"__RECIPIENT_HANDLE__"', ($RecipientHandle | ConvertTo-Json -Compress))
$config = $config.Replace('"__RELAY_TOKEN_FILE__"', ($RelayTokenFile | ConvertTo-Json -Compress))
if ($PSCmdlet.ShouldProcess($target, 'Install Coordinator helpers, policy, local config and AGENTS rules')) {
    foreach ($file in $files) {
        $from = Join-Path $source $file
        $to = Join-Path $target $file
        if ($from -eq $to) { continue }
        New-Item -ItemType Directory -Path (Split-Path -Parent $to) -Force | Out-Null
        Copy-Item -LiteralPath $from -Destination $to -Force
    }
    New-Item -ItemType Directory -Path (Join-Path $target '.local\orca-checkpoints') -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $target 'config') -Force | Out-Null
    # Never overwrite a registered identity/token reference or widen its policy.
    if (-not (Test-Path -LiteralPath $configPath)) {
        [IO.File]::WriteAllText($configPath, $config, (New-Object Text.UTF8Encoding($false)))
    }
    if (-not (Test-Path -LiteralPath $policyPath)) {
        Copy-Item -LiteralPath (Join-Path $source 'config\relay-agent.json') -Destination $policyPath
    }
    if (-not $hasRules) { Set-Content -LiteralPath $agentsPath -Value ($agents.TrimEnd() + "`n`n" + $rules) -Encoding UTF8 }
    Copy-Item -LiteralPath (Join-Path $templates 'coordinator-handoff.md') -Destination (Join-Path $target '.local\coordinator-handoff.md') -Force
}
