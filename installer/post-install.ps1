<#
.SYNOPSIS
    AI Explorer post-install: config bootstrap.

.DESCRIPTION
    Called by Inno Setup [Run] after files are copied. Runs in the user's
    context (the installer runs non-elevated, PrivilegesRequired=lowest).

    If %APPDATA%\ai-explorer\config.json doesn't exist, create it with
    sensible defaults. An existing config.json is never touched.
#>

[CmdletBinding()]
param(
    [string]$InstallDir = $PSScriptRoot
)

$ErrorActionPreference = 'Continue'
$logDir = Join-Path $env:LOCALAPPDATA 'ai-explorer\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir ("post-install-{0:yyyyMMdd-HHmmss}" -f (Get-Date))
Start-Transcript -Path $log -Append | Out-Null

try {
    # ── 1. Config bootstrap ──────────────────────────────────────────────
    $configDir = Join-Path $env:APPDATA 'ai-explorer'
    $configPath = Join-Path $configDir 'config.json'
    New-Item -ItemType Directory -Force -Path $configDir | Out-Null
    if (-not (Test-Path $configPath)) {
        Write-Host "Creating default config.json"
        $bytes = New-Object byte[] 32
        [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
        $token = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
        $defaultData = Join-Path $env:USERPROFILE 'AI Explorer\Data'
        $cfg = [PSCustomObject]@{
            token = $token
            bind = '127.0.0.1'
            port = 58479
            dataPath = $defaultData
            # Fresh install: the user has NOT chosen a data folder yet. Must be
            # an explicit false - the daemon treats a *missing* flag as "config
            # predates the first-run picker" and marks it confirmed, which made
            # fresh installs skip the data-folder screen (this script writes the
            # config before the app's first launch).
            dataPathConfirmed = $false
            # Same for the first-run setup guide (CLI install, layout, options):
            # a missing flag would read as an existing user.
            onboardingDone = $false
        }
        # A new install is AI-only: no cmd/PowerShell tab, Cursor or OpenCode
        # (daemon Config.ts aiOnly). Not if the app was used here before - a
        # session.db without its config.json is someone's existing tabs.
        if (-not (Test-Path (Join-Path $configDir 'session.db'))) {
            $cfg | Add-Member -NotePropertyName aiOnly -NotePropertyValue $true
        }
        # WriteAllText with a no-BOM UTF8 encoding. PowerShell 5.1's
        # `Set-Content -Encoding UTF8` prepends a BOM, which Node's
        # JSON.parse(readFileSync('utf8')) chokes on — that crashed the
        # daemon before it could open the DB or show a window on clean
        # installs. (The daemon now also strips a BOM defensively, but we
        # avoid writing one in the first place.)
        $json = $cfg | ConvertTo-Json -Depth 4
        [System.IO.File]::WriteAllText($configPath, $json, (New-Object System.Text.UTF8Encoding $false))
    } else {
        Write-Host "Existing config.json preserved at $configPath"
    }

    Write-Host ""
    Write-Host "post-install complete." -ForegroundColor Green
} finally {
    Stop-Transcript | Out-Null
}
