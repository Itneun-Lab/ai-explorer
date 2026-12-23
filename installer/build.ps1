[CmdletBinding()]
param(
    [string]$Version,
    [switch]$SkipBuild,
    [switch]$NoIscc
)

$ErrorActionPreference = 'Stop'

# ── Version resolution ─────────────────────────────────────────────────────
# Priority: -Version arg > $env:AIEX_VERSION > $env:CI fallback (package.json) > interactive prompt
if (-not $Version) {
    if ($env:AIEX_VERSION) {
        $Version = $env:AIEX_VERSION
    } elseif ($env:CI) {
        $pkg = Get-Content (Join-Path $PSScriptRoot '..\package.json') -Raw | ConvertFrom-Json
        $Version = $pkg.version
    } else {
        $pkg = Get-Content (Join-Path $PSScriptRoot '..\package.json') -Raw | ConvertFrom-Json
        Write-Host ""
        Write-Host "Current package.json version: $($pkg.version)" -ForegroundColor Cyan
        $entered = Read-Host "Enter version for this build (Enter = use current)"
        if ($entered) { $Version = $entered } else { $Version = $pkg.version }
    }
}

if ($Version -notmatch '^\d+\.\d+\.\d+') {
    throw "Version '$Version' is not a valid semver (e.g. 3.1.0)"
}

Write-Host "Building installer for version: $Version" -ForegroundColor Green

# ── Stage 1: electron-builder ──────────────────────────────────────────────
# Build the Electron app dir into build\app\win-unpacked. asarUnpack keeps
# the native modules (better-sqlite3, node-pty) outside the asar; the web UI
# and schema.sql ship inside it under build/electron/.
if (-not $SkipBuild) {
    Write-Host ""
    Write-Host "=== Stage 1: electron-builder (dir) ===" -ForegroundColor Cyan
    Push-Location (Join-Path $PSScriptRoot '..')
    try {
        & npm run build:electron
        if ($LASTEXITCODE -ne 0) { throw "build:electron failed" }
        & npx electron-builder build --dir --publish never --config.extraMetadata.version=$Version
        if ($LASTEXITCODE -ne 0) { throw "electron-builder failed" }
    } finally {
        Pop-Location
    }
}

# ── Stage 2: check the app dir Inno packs ──────────────────────────────────
# setup.iss reads build\app\win-unpacked directly — no staging copy (that
# was a second ~400MB copy of the same files on every build).
$builderOutput = Join-Path $PSScriptRoot '..\build\app\win-unpacked'
if (-not (Test-Path $builderOutput)) {
    throw "electron-builder output not found at $builderOutput. Run without -SkipBuild."
}
# The app cannot start without these; a wrong exclude in package.json's
# "files" would only show on the user's PC.
$unpacked = Join-Path $builderOutput 'resources\app.asar.unpacked\node_modules'
foreach ($need in @(
    'better-sqlite3\prebuilds\win32-x64.node',
    'node-pty\build\Release\conpty\conpty.dll'   # src/daemon/session/conpty.ts looks here
)) {
    if (-not (Test-Path (Join-Path $unpacked $need))) { throw "packaged app is missing $need" }
}
# Without it no installed copy could ever update itself.
if (-not (Test-Path (Join-Path $builderOutput 'resources\update\install-update.ps1'))) {
    throw 'packaged app is missing resources\update\install-update.ps1'
}
# node-pty loads its own build first, else the prebuilt one, each with the
# ConPTY files beside it.
$ptyDir = @('node-pty\build\Release', 'node-pty\prebuilds\win32-x64') |
    Where-Object { Test-Path (Join-Path $unpacked "$_\conpty.node") } | Select-Object -First 1
if (-not $ptyDir) { throw 'packaged app is missing node-pty conpty.node' }
foreach ($need in @('conpty\conpty.dll', 'conpty\OpenConsole.exe')) {
    if (-not (Test-Path (Join-Path $unpacked "$ptyDir\$need"))) { throw "packaged app is missing $ptyDir\$need" }
}
$count = (Get-ChildItem $builderOutput -Recurse -File | Measure-Object | ForEach-Object Count)
Write-Host "Packing $count files from build\app\win-unpacked"

# ── Stage 3: iscc ──────────────────────────────────────────────────────────
# Inno Setup is a 32-bit installer that lands in Program Files (x86) by
# default. The current PowerShell session won't see a freshly-installed
# Inno in PATH until it's restarted, so probe the standard install
# locations + the uninstall registry entry directly.
$iscc = (Get-Command iscc.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Path
if (-not $iscc) {
    $candidates = @(
        "${env:ProgramFiles(x86)}\Inno Setup 6\iscc.exe",
        "$env:ProgramFiles\Inno Setup 6\iscc.exe",
        # user-scope install (winget --scope user, or "current user only" option)
        "$env:LOCALAPPDATA\Programs\Inno Setup 6\iscc.exe"
    )
    foreach ($hive in @(
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Inno Setup 6_is1',
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Inno Setup 6_is1',
        'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Inno Setup 6_is1'
    )) {
        $loc = (Get-ItemProperty -Path $hive -Name InstallLocation -ErrorAction SilentlyContinue).InstallLocation
        if ($loc) { $candidates += (Join-Path $loc 'iscc.exe') }
    }
    # Last resort: recursive search under a few likely roots. Slower but
    # catches custom install paths.
    if (-not ($candidates | Where-Object { Test-Path $_ })) {
        $roots = @("$env:LOCALAPPDATA\Programs", "${env:ProgramFiles(x86)}", "$env:ProgramFiles") |
            Where-Object { $_ -and (Test-Path $_) }
        foreach ($root in $roots) {
            $hit = Get-ChildItem -Path $root -Filter iscc.exe -Recurse -ErrorAction SilentlyContinue |
                Select-Object -First 1
            if ($hit) { $candidates += $hit.FullName }
        }
    }
    foreach ($c in $candidates) {
        if (Test-Path $c) { $iscc = $c; break }
    }
}
if (-not $iscc) {
    Write-Host "Inno Setup not found. Install with: winget install -e --id JRSoftware.InnoSetup" -ForegroundColor Yellow
    Write-Host "If just installed, open a NEW PowerShell window so PATH refreshes, then re-run." -ForegroundColor Yellow
    if ($NoIscc) { exit 0 } else { throw "iscc.exe required" }
}
Write-Host "Using iscc: $iscc"

Write-Host ""
Write-Host "=== Stage 3: iscc ===" -ForegroundColor Cyan
& $iscc /DMyAppVersion="$Version" (Join-Path $PSScriptRoot 'setup.iss')
if ($LASTEXITCODE -ne 0) { throw "iscc failed" }

Write-Host ""
Write-Host "✅ Installer built: dist\AIExplorer-Setup-$Version-x64.exe" -ForegroundColor Green
$built = Join-Path $PSScriptRoot "..\dist\AIExplorer-Setup-$Version-x64.exe"
$hash = (Get-FileHash -LiteralPath $built -Algorithm SHA256).Hash.ToLower()
Write-Host "SHA-256: $hash"
# The app's updater and the release page read this file: "<hash>  <file name>".
# LF: `sha256sum -c` takes a CR for part of the name.
"$hash  $(Split-Path $built -Leaf)`n" | Set-Content -LiteralPath "$built.sha256" -Encoding ascii -NoNewline

# Keep only the installer just built: drop other versions' setup files
# (.exe, its .sha256 and any .zip made from them). Runs only after a
# successful build.
$dist = Join-Path $PSScriptRoot '..\dist'
$keep = "AIExplorer-Setup-$Version-x64"
Get-ChildItem -Path $dist -File -Filter 'AIExplorer-Setup-*-x64.*' -ErrorAction SilentlyContinue |
    Where-Object { -not $_.Name.StartsWith("$keep.") -and $_.Extension -in '.exe', '.zip', '.sha256' } |
    ForEach-Object {
        try {
            Remove-Item -LiteralPath $_.FullName -Force -ErrorAction Stop
            Write-Host "Removed old installer: dist\$($_.Name)"
        } catch {
            Write-Host "Could not remove dist\$($_.Name): $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
