# Runs a downloaded AI Explorer installer after the app has quit, puts the
# previous version back if that fails, and starts the app again.
# Started by src/electron/main/update/install.ts, which has already copied the
# install folder to <dir>\backup\app. ASCII only (Windows PowerShell 5.1).
#
# Values come in environment variables, never on the command line: a folder
# name can hold any quote PowerShell ends a string at.
#   AIE_UPDATE_DIR      the updates folder (lock, backup, result, logs)
#   AIE_UPDATE_SETUP    the installer
#   AIE_UPDATE_SHA256   its hash, lower case
#   AIE_UPDATE_VERSION  the version it installs
#   AIE_UPDATE_APPDIR   the install folder
#   AIE_UPDATE_PID      the app process to wait for
#   AIE_UPDATE_ARGS     command line for the app when it starts again
#   AIE_UPDATE_KEYS     registry keys to back up, separated by |; the first is
#                       the uninstall key
#   AIE_UPDATE_SHORTCUTS  1: back up the shortcuts too
#   AIE_UPDATE_PSMODULEPATH  the app's own PSModulePath, given back to it

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$dir = $env:AIE_UPDATE_DIR
$setup = $env:AIE_UPDATE_SETUP
$version = $env:AIE_UPDATE_VERSION
$appDir = $env:AIE_UPDATE_APPDIR
$launchArgs = $env:AIE_UPDATE_ARGS
$keys = @($env:AIE_UPDATE_KEYS -split '\|' | Where-Object { $_ })
$exe = Join-Path $appDir 'AI Explorer.exe'
$backup = Join-Path $dir 'backup'
$sys = [Environment]::GetFolderPath('System')

function Write-Log([string]$text) {
    try {
        [IO.File]::AppendAllText((Join-Path $dir 'update.log'),
            ('{0:yyyy-MM-dd HH:mm:ss} {1}{2}' -f (Get-Date), $text, [Environment]::NewLine))
    } catch { }
}

# Held until just before the app starts again: a copy started meanwhile sees
# it and exits (its exe would be in the installer's way), and the app that
# started this script waits for it before it quits. Windows lets go of it
# whatever way this process ends.
try {
    $lock = [IO.File]::Open((Join-Path $dir 'installing.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
} catch {
    Write-Log "another install is running: $($_.Exception.Message)"
    exit 1
}

# Folders of the shortcuts Setup makes: Start menu group and desktop.
function Get-ShortcutPlaces {
    $group = 'AI Explorer'
    try {
        $g = (Get-ItemProperty -LiteralPath "Registry::$($keys[0])").'Inno Setup: Icon Group'
        if ($g) { $group = $g }
    } catch { }
    @(
        @{ Name = 'startmenu'; From = (Join-Path ([Environment]::GetFolderPath('Programs')) $group); Filter = '*.lnk' }
        @{ Name = 'desktop'; From = [Environment]::GetFolderPath('DesktopDirectory'); Filter = 'AI Explorer.lnk' }
    )
}

function Backup-Extras {
    $i = 0
    foreach ($k in $keys) {
        $file = Join-Path $backup "key$i.reg"
        if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
        if (Test-Path -LiteralPath "Registry::$k") {
            & "$sys\reg.exe" export $k $file /y | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "reg export failed ($LASTEXITCODE)" }
        }
        $i++
    }
    if ($env:AIE_UPDATE_SHORTCUTS -eq '1') {
        foreach ($p in Get-ShortcutPlaces) {
            $to = Join-Path $backup $p.Name
            if (Test-Path -LiteralPath $to) { Remove-Item -LiteralPath $to -Recurse -Force }
            New-Item -ItemType Directory -Path $to -Force | Out-Null
            if (Test-Path -LiteralPath $p.From) {
                Get-ChildItem -LiteralPath $p.From -Filter $p.Filter -File | Copy-Item -Destination $to -Force
            }
        }
    }
}

# Everything back as it was. Files that didn't change are not copied.
function Restore-Previous {
    & "$sys\robocopy.exe" (Join-Path $backup 'app') $appDir /MIR /COPY:DAT /DCOPY:DAT /R:10 /W:1 /NP /NFL /NDL /NJH /NJS | Out-Null
    $copied = $LASTEXITCODE -lt 8
    Write-Log "restore: robocopy $LASTEXITCODE"
    for ($i = 0; $i -lt $keys.Count; $i++) {
        $file = Join-Path $backup "key$i.reg"
        if (Test-Path -LiteralPath $file) {
            # reg.exe says "completed successfully" on stderr, which Stop would throw on.
            $p = Start-Process -FilePath "$sys\reg.exe" -ArgumentList "import `"$file`"" -WindowStyle Hidden -PassThru -Wait
            if ($p.ExitCode -ne 0) { $copied = $false; Write-Log "restore: reg import $($p.ExitCode)" }
        }
    }
    if ($env:AIE_UPDATE_SHORTCUTS -eq '1') {
        foreach ($p in Get-ShortcutPlaces) {
            $links = @(Get-ChildItem -LiteralPath (Join-Path $backup $p.Name) -File)
            if ($links.Count -eq 0) { continue }
            if (-not (Test-Path -LiteralPath $p.From)) { New-Item -ItemType Directory -Path $p.From -Force | Out-Null }
            $links | Copy-Item -Destination $p.From -Force
        }
    }
    return $copied
}

function Test-Installed {
    if (-not (Test-Path -LiteralPath $exe)) { return $false }
    if (-not (Test-Path -LiteralPath (Join-Path $appDir 'resources\app.asar'))) { return $false }
    $v = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
    return ("$v".Trim() + '.').StartsWith("$version.")
}

function Save-Result {
    try {
        $result = @{ version = $version; ok = $ok; stage = $stage; exitCode = $exitCode; restored = $restored }
        [IO.File]::WriteAllText((Join-Path $dir 'result.json'), ($result | ConvertTo-Json -Compress))
    } catch { Write-Log "result not saved: $($_.Exception.Message)" }
}

$stage = 'wait'
$ok = $false
$changed = $false
$restored = $true
$exitCode = $null
$held = $null
try {
    Write-Log "install $version"
    # The app, then anything else still running from its folder (helpers of a
    # tab that is closing). The installer deals with what stays.
    $deadline = (Get-Date).AddSeconds(60)
    while (Get-Process -Id ([int]$env:AIE_UPDATE_PID) -ErrorAction SilentlyContinue) {
        if ((Get-Date) -gt $deadline) { throw 'the app did not quit' }
        Start-Sleep -Milliseconds 200
    }
    $prefix = $appDir.TrimEnd('\') + '\'
    $deadline = (Get-Date).AddSeconds(10)
    while (@(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($prefix, 'OrdinalIgnoreCase') }).Count -gt 0) {
        if ((Get-Date) -gt $deadline) { break }
        Start-Sleep -Milliseconds 300
    }

    $stage = 'hash'
    # Open until the end, for reading only: nobody can swap the file between
    # this check and its start.
    $held = [IO.File]::Open($setup, 'Open', 'Read', 'Read')
    $sha = [Security.Cryptography.SHA256]::Create()
    $hash = ([BitConverter]::ToString($sha.ComputeHash($held)) -replace '-', '').ToLowerInvariant()
    if ($hash -ne $env:AIE_UPDATE_SHA256) { throw 'hash mismatch' }

    $stage = 'backup'
    Backup-Extras

    $stage = 'setup'
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = $setup
    $psi.Arguments = "/SILENT /SUPPRESSMSGBOXES /NORESTART /NOCANCEL /NORESTARTAPPLICATIONS /LOG=`"$(Join-Path $dir 'setup.log')`""
    $psi.WorkingDirectory = $dir
    $psi.UseShellExecute = $false
    $changed = $true
    # What stays if the PC goes off from here on: the app then keeps the backup.
    $restored = $false
    Save-Result
    $p = [Diagnostics.Process]::Start($psi)
    $p.WaitForExit()
    $exitCode = $p.ExitCode
    # Setup.exe only waits for the real one it unpacked. Ended by hand, it
    # leaves that running: never touch the folder at the same time.
    $child = [IO.Path]::GetFileNameWithoutExtension($setup) + '.tmp'
    while (Get-Process -Name $child -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 300 }
    Write-Log "setup exit $exitCode"
    if ($exitCode -ne 0) { throw "setup exit $exitCode" }

    $stage = 'verify'
    if (-not (Test-Installed)) { throw 'the installed files are not the new version' }
    $stage = 'done'
    $ok = $true
    $restored = $true
} catch {
    Write-Log "failed at ${stage}: $($_.Exception.Message)"
    if ($changed) {
        try { $restored = [bool](Restore-Previous) } catch {
            $restored = $false
            Write-Log "restore failed: $($_.Exception.Message)"
        }
    }
}
if ($held) { $held.Dispose() }

Save-Result
$lock.Dispose()

# The app starts with the environment it had, not ours.
$given = $env:AIE_UPDATE_PSMODULEPATH
Get-ChildItem Env: | Where-Object { $_.Name -like 'AIE_UPDATE_*' -or $_.Name -like 'AIE_START_*' } | ForEach-Object { Remove-Item -LiteralPath "Env:$($_.Name)" }
if ($given) { $env:PSModulePath = $given } else { Remove-Item Env:PSModulePath -ErrorAction SilentlyContinue }
try {
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $psi.Arguments = "$launchArgs"
    $psi.WorkingDirectory = [Environment]::GetFolderPath('UserProfile')
    $psi.UseShellExecute = $false
    [void][Diagnostics.Process]::Start($psi)
} catch { Write-Log "app not started: $($_.Exception.Message)" }

# Kept when the previous version could not be put back completely.
if ($restored) {
    try { [IO.Directory]::Delete($backup, $true) } catch { Write-Log "backup not removed: $($_.Exception.Message)" }
}
