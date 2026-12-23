<#
.SYNOPSIS
    AI Explorer post-uninstall: stop Electron, remove runtime state,
    leave user data intact.

.DESCRIPTION
    User data (%APPDATA%\ai-explorer\session.db, history.jsonl, dataPath
    folder) is preserved across uninstall + reinstall so users don't lose
    sessions. Only runtime state (lockfile) is removed.
#>

[CmdletBinding()]
param(
    [string]$InstallDir = $PSScriptRoot
)

$ErrorActionPreference = 'Continue'

Get-Process -Name 'AI Explorer' -ErrorAction SilentlyContinue | ForEach-Object {
    Write-Host "Stopping AI Explorer.exe (pid=$($_.Id))"
    Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Seconds 1

$lockfile = Join-Path $env:APPDATA 'ai-explorer\daemon.lock'
if (Test-Path $lockfile) {
    Remove-Item $lockfile -ErrorAction SilentlyContinue
}

# Downloaded installers and update logs (src/electron/main/update). No user data.
$updates = Join-Path $env:LOCALAPPDATA 'ai-explorer\updates'
if (Test-Path -LiteralPath $updates) {
    Remove-Item -LiteralPath $updates -Recurse -Force -ErrorAction SilentlyContinue
}

# Preserve user data — DO NOT delete %APPDATA%\ai-explorer\session.db or
# the configured dataPath. The user can manually remove those if they want
# a clean slate. See installer/README.md.

Write-Host "post-uninstall complete."
