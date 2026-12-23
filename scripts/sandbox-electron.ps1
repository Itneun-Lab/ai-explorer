<#
.SYNOPSIS
    Run the FULL Electron shell from source against the isolated .sandbox
    data root — for verifying Electron-only behavior (custom titlebar, tray,
    frameless window, maximize, session-end) without touching the installed
    app.

.DESCRIPTION
    - Data root: <repo>\.sandbox.
    - userData: <repo>\.sandbox\chromium-profile — isolates the Chromium
      profile AND the single-instance lock, so this shell runs beside the
      installed app (which keeps holding its own lock).
    - No port is opened; set AI_EXPLORER_DEBUG_PORT to inspect the window
      over the Chrome DevTools Protocol.

.EXAMPLE
    npm run sandbox:electron
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repo = Resolve-Path (Join-Path $PSScriptRoot '..')

Push-Location $repo
try {
    $root = Join-Path $repo '.sandbox'
    New-Item -ItemType Directory -Force -Path $root | Out-Null
    $config = Join-Path $root 'config.json'
    if (-not (Test-Path $config)) {
        $cfg = [ordered]@{
            token      = 'sandbox'
            bind       = '127.0.0.1'
            port       = 58479
            dataPath   = (Join-Path $root 'data')
            layoutMode = 'four'
        } | ConvertTo-Json
        [System.IO.File]::WriteAllText($config, $cfg, (New-Object System.Text.UTF8Encoding $false))
        Write-Host "sandbox config created: $config"
    }

    # Launched from inside a Claude Code (or other agent) session, this process
    # inherits that session's env: NO_COLOR=1 makes every CLI tab render
    # monochrome, and CLAUDECODE / CLAUDE_CODE_* make claude think it is a
    # child session. The installed app (started from Explorer) never sees
    # these, so strip them to make the sandbox match real usage.
    foreach ($v in @('NO_COLOR', 'CLAUDECODE') + @(Get-ChildItem env: | Where-Object { $_.Name -like 'CLAUDE_CODE_*' } | ForEach-Object { $_.Name })) {
        Remove-Item "env:$v" -ErrorAction SilentlyContinue
    }
    $env:AI_EXPLORER_ROOT = $root
    # Never npm-update the user's real global CLIs from a sandbox daemon.
    $env:AIE_NO_CLI_AUTOUPDATE = '1'
    # Nor run their --version at start for the CLI update notice (a switch
    # for the VM tests, which a shell used for one may still carry).
    Remove-Item env:AIE_CLI_NOTICE_CHECK -ErrorAction SilentlyContinue
    $env:AI_EXPLORER_USERDATA = Join-Path $root 'chromium-profile'
    Write-Host ""
    Write-Host "── AI Explorer ELECTRON sandbox ─────────────────" -ForegroundColor Cyan
    Write-Host "  root     : $root"
    Write-Host "  userData : $env:AI_EXPLORER_USERDATA"
    Write-Host "─────────────────────────────────────────────────"
    npm run start:electron
} finally {
    Pop-Location
}
