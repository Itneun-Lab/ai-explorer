<#
sbx.ps1 — host-side controller for UI testing inside Windows Sandbox (wsb CLI, Windows 11 24H2+).

  start    -App <dir|exe> [-Prereqs desktop:10.0,vcredist-dlls] [-NoNetwork] [-MemoryMB n] [-ShowWindow] [-Restart] [-AppWritable]
  status
  exec     -Code '<powershell>' | -File <host.ps1>   [-AsSystem] [-TimeoutSec n]
  run      -Scenario <host.ps1> [-KeepOpen] [-TimeoutSec n]
  step     <windows|tree|shot|launch|wait|focus|invoke|click|rclick|dclick|move|drag|type|keys|read|close>
           [-Target id:x|name:x[;type:Button]] [-Value s] [-Window title] [-X n -Y n] [-ToX n -ToY n] [-Depth n] [-Crop] [-NoShot] [-SettleMs n]
  install  -Prereqs <list>
  cache    -Prereqs <list> [-Refresh]
  show | hide
  stop

Everything prints JSON. Guest paths: C:\sbx\app (app, RO), C:\sbx\work (run dir, RW), C:\sbx\tools (RO), C:\sbx\cache (RO).
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)][string]$Command = 'help',
    [Parameter(Position = 1)][string]$Action,
    [string]$App, [string]$Prereqs, [switch]$NoNetwork, [int]$MemoryMB, [switch]$ShowWindow, [switch]$Restart, [switch]$AppWritable,
    [string]$Code, [string]$File, [switch]$AsSystem,
    [string]$Scenario, [switch]$KeepOpen,
    [string]$Target, [string]$Value, [string]$Window, [int]$X = -1, [int]$Y = -1, [int]$ToX = -1, [int]$ToY = -1, [int]$Depth, [switch]$Crop, [switch]$NoShot, [int]$SettleMs,
    [int]$TimeoutSec = 0, [switch]$Refresh
)

$ErrorActionPreference = 'Stop'
$ValueGiven = $PSBoundParameters.ContainsKey('Value')   # script-level: functions see their own $PSBoundParameters
$SbxHome = if ($env:SANDBOX_UI_TEST_HOME) { $env:SANDBOX_UI_TEST_HOME } else { Join-Path $env:USERPROFILE '.sandbox-ui-test' }
$CacheDir = Join-Path $SbxHome 'cache'
$RunsDir = Join-Path $SbxHome 'runs'
$SessionFile = Join-Path $SbxHome 'session.json'
$GuestTools = Join-Path $PSScriptRoot 'guest'
$GuestPS = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File'
New-Item $CacheDir, $RunsDir -ItemType Directory -Force | Out-Null

function Out-Result($obj) { $obj | ConvertTo-Json -Depth 8 }
function Write-Utf8([string]$Path, [string]$Text) { [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding($false))) }
function Read-JsonFile([string]$Path) { [IO.File]::ReadAllText($Path) | ConvertFrom-Json }
function Write-GuestScript([string]$Path, [string]$Text) {
    # Windows PowerShell 5.1 (guest) reads BOM-less .ps1 as the ANSI code page (CP949 on Korean Windows),
    # which garbles non-ASCII text and can even break string quoting. Always ship scripts as UTF-8 *with* BOM.
    [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding($true)))
}
function New-ShortId { (Get-Date -Format 'HHmmss') + '-' + ([guid]::NewGuid().ToString('N').Substring(0, 6)) }

# ------------------------------------------------------------------ wsb helpers
function Get-RunningSandboxIds {
    $raw = wsb list --raw 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $raw) { return @() }
    return @(("$raw" | ConvertFrom-Json).WindowsSandboxEnvironments | ForEach-Object { $_.Id })
}

function Invoke-Wsb([string[]]$WsbArgs, [int]$Timeout = 600) {
    # Runs wsb.exe with a timeout (wsb exec blocks until the guest process exits).
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = (Get-Command wsb.exe).Source
    $psi.Arguments = ($WsbArgs | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join ' '
    $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.CreateNoWindow = $true
    $p = [Diagnostics.Process]::Start($psi)
    $outTask = $p.StandardOutput.ReadToEndAsync(); $errTask = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit($Timeout * 1000)) { try { $p.Kill() } catch {}; return [pscustomobject]@{ ExitCode = -1; Output = 'TIMEOUT'; TimedOut = $true } }
    return [pscustomobject]@{ ExitCode = $p.ExitCode; Output = ($outTask.Result + $errTask.Result).Trim(); TimedOut = $false }
}

function Invoke-Guest([string]$Id, [string]$CommandLine, [switch]$System, [int]$Timeout = 600) {
    $runAs = if ($System) { 'System' } else { 'ExistingLogin' }
    Invoke-Wsb @('exec', '--id', $Id, '-c', $CommandLine, '-r', $runAs) $Timeout
}

function Wait-HostFile([string]$Path, [int]$Timeout) {
    $deadline = (Get-Date).AddSeconds($Timeout)
    while (-not (Test-Path $Path)) {
        if ((Get-Date) -gt $deadline) { return $false }
        Start-Sleep -Milliseconds 100
    }
    Start-Sleep -Milliseconds 50   # let the writer finish flushing
    return $true
}

function Get-Session {
    if (-not (Test-Path $SessionFile)) { throw 'no active session — run: sbx.ps1 start -App <path>' }
    $s = Read-JsonFile $SessionFile
    if ((Get-RunningSandboxIds) -notcontains $s.id) {
        Remove-Item $SessionFile -Force
        throw "session sandbox $($s.id) is no longer running — start a new one"
    }
    return $s
}

function Get-SandboxWindow { Get-Process WindowsSandboxRemoteSession -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0 | Select-Object -First 1 }
function Set-SandboxWindow([int]$Cmd) {
    if (-not ('SbxHostWin' -as [type])) { Add-Type -Name SbxHostWin -Namespace '' -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);' }
    $w = Get-SandboxWindow
    if ($w) { [SbxHostWin]::ShowWindow($w.MainWindowHandle, $Cmd) | Out-Null; return $true }
    return $false
}

# ------------------------------------------------------------------ prerequisites
function Get-CachedDownload([string]$Url, [string]$Name) {
    $path = Join-Path $CacheDir $Name
    if ($Refresh -or -not (Test-Path $path)) {
        $ProgressPreference = 'SilentlyContinue'
        Write-Host "downloading $Url" -ForegroundColor DarkGray
        # Download outside the (possibly sandbox-mapped) cache, then copy in with retries:
        # AV scanning or the mapping can briefly lock fresh files.
        $tmp = Join-Path $env:TEMP ("sbx-dl-" + [guid]::NewGuid().ToString('N') + '-' + $Name)
        Invoke-WebRequest $Url -OutFile $tmp -UseBasicParsing
        for ($i = 1; ; $i++) {
            try { Copy-Item $tmp $path -Force; break }
            catch { if ($i -ge 10) { throw }; Start-Sleep -Seconds 2 }
        }
        Remove-Item $tmp -Force -ErrorAction SilentlyContinue
    }
    return $path
}

function Get-VcDllFolder([string]$Arch) {
    # App-local style: copy the host's installed VC++ runtime DLLs (incl. debug *d.dll) — seconds instead of ~4 min of MSI.
    $src = if ($Arch -eq 'x86') { "$env:WINDIR\SysWOW64" } else { "$env:WINDIR\System32" }
    $dst = Join-Path $CacheDir "vcdlls-$Arch"
    if ($Refresh -or -not (Test-Path $dst)) {
        New-Item $dst -ItemType Directory -Force | Out-Null
        Get-ChildItem $src -File | Where-Object { $_.Name -match '^(vcruntime140|msvcp140|concrt140|vccorlib140|mfc140|mfcm140|vcomp140)' -and $_.Name -notmatch '_clr0400' } |
            Copy-Item -Destination $dst -Force
        foreach ($n in 'ucrtbased.dll') { if (Test-Path "$src\$n") { Copy-Item "$src\$n" $dst -Force } }
    }
    if (-not (Get-ChildItem $dst -Filter 'vcruntime140*.dll')) { throw "no VC++ runtime DLLs found in $src on the host; use 'vcredist' instead" }
    return $dst
}

function Resolve-Prereqs([string]$List) {
    # Returns install items with HOST paths under the cache dir (mapped to C:\sbx\cache in the guest).
    $items = New-Object System.Collections.ArrayList
    $seen = @{}
    function Add-PrereqItem($h) { if (-not $seen.ContainsKey($h.name)) { $seen[$h.name] = 1; [void]$items.Add($h) } }
    foreach ($raw in ($List -split '[,\s]+' | Where-Object { $_ })) {
        $kind, $ver = $raw -split ':', 2
        switch ($kind.ToLower()) {
            { $_ -in 'dotnet', 'desktop', 'aspnet' } {
                if (-not $ver) { throw "$kind needs a channel, e.g. ${kind}:8.0" }
                $f = Get-CachedDownload "https://aka.ms/dotnet/$ver/dotnet-runtime-win-x64.zip" "dotnet-runtime-$ver-win-x64.zip"
                Add-PrereqItem @{ name = "dotnet-$ver"; kind = 'dotnet-zip'; file = $f }
                if ($_ -eq 'desktop') { $f = Get-CachedDownload "https://aka.ms/dotnet/$ver/windowsdesktop-runtime-win-x64.zip" "windowsdesktop-runtime-$ver-win-x64.zip"; Add-PrereqItem @{ name = "desktop-$ver"; kind = 'dotnet-zip'; file = $f } }
                if ($_ -eq 'aspnet') { $f = Get-CachedDownload "https://aka.ms/dotnet/$ver/aspnetcore-runtime-win-x64.zip" "aspnetcore-runtime-$ver-win-x64.zip"; Add-PrereqItem @{ name = "aspnet-$ver"; kind = 'dotnet-zip'; file = $f } }
            }
            'vcredist-dlls' {
                Add-PrereqItem @{ name = 'vcdlls-x64'; kind = 'copy'; file = (Join-Path (Get-VcDllFolder 'x64') '*'); dest = 'C:\Windows\System32' }
                if ($ver -eq 'all' -or $ver -eq 'x86') { Add-PrereqItem @{ name = 'vcdlls-x86'; kind = 'copy'; file = (Join-Path (Get-VcDllFolder 'x86') '*'); dest = 'C:\Windows\SysWOW64' } }
            }
            'webview2' {
                # The guest has the Evergreen WebView2 runtime FILES but not their EdgeUpdate registration, so
                # WebView2 apps (Tauri, WinUI, WPF/WinForms WebView2) show "Could not find the WebView2 Runtime".
                Add-PrereqItem @{ name = 'webview2-register'; kind = 'webview2-register' }
            }
            'vcredist' {
                $arch = if ($ver -eq 'x86') { 'x86' } else { 'x64' }
                $f = Get-CachedDownload "https://aka.ms/vs/17/release/vc_redist.$arch.exe" "vc_redist.$arch.exe"
                Add-PrereqItem @{ name = "vcredist-$arch"; kind = 'exe'; file = $f; args = '/install /quiet /norestart' }
            }
            default {
                # A host file path: .msi / .zip (-> C:\sbx\opt\<name>) / .exe (needs quiet args -> use exec instead)
                $p = $raw
                if (-not (Test-Path $p)) { throw "unknown prerequisite '$raw' (known: dotnet:X, desktop:X, aspnet:X, vcredist-dlls[:all], vcredist[:x86], webview2, or a .msi/.zip path)" }
                $leaf = Split-Path $p -Leaf
                $dest = Join-Path $CacheDir "files\$leaf"
                New-Item (Split-Path $dest) -ItemType Directory -Force | Out-Null
                Copy-Item $p $dest -Force
                switch ([IO.Path]::GetExtension($p).ToLower()) {
                    '.msi' { Add-PrereqItem @{ name = $leaf; kind = 'msi'; file = $dest } }
                    '.zip' { Add-PrereqItem @{ name = $leaf; kind = 'zip'; file = $dest; dest = "C:\sbx\opt\$([IO.Path]::GetFileNameWithoutExtension($p))" } }
                    default { throw "for '$leaf' use: sbx.ps1 exec -AsSystem -Code '& C:\sbx\cache\files\$leaf /quiet'" }
                }
            }
        }
    }
    return , $items
}

function ConvertTo-GuestPath([string]$HostPath) {
    $full = [IO.Path]::GetFullPath($HostPath)
    if ($full.StartsWith($CacheDir, [StringComparison]::OrdinalIgnoreCase)) { return 'C:\sbx\cache' + $full.Substring($CacheDir.Length) }
    throw "not under cache: $HostPath"
}

function Install-Prereqs($Session, [string]$List, $Resolved) {
    $items = if ($Resolved) { $Resolved } else { Resolve-Prereqs $List }
    if ($items.Count -eq 0) { return $null }
    $id = New-ShortId
    $dir = Join-Path $Session.runDir '_install'
    New-Item $dir -ItemType Directory -Force | Out-Null
    $guestItems = foreach ($i in $items) { $g = @{} + $i; if ($i.file) { $g.file = ConvertTo-GuestPath $i.file }; $g }
    Write-Utf8 (Join-Path $dir "$id.req.json") (@{ items = @($guestItems) } | ConvertTo-Json -Depth 4)
    $hasMsi = @($items | Where-Object { $_.kind -in 'msi', 'exe' }).Count -gt 0
    $timeout = if ($TimeoutSec) { $TimeoutSec } elseif ($hasMsi) { 1200 } else { 300 }
    if ($hasMsi) { Write-Host 'note: MSI-based installers stall ~120s per MSI package inside Windows Sandbox (environment issue, not the app).' -ForegroundColor Yellow }
    $r = Invoke-Guest $Session.id "$GuestPS C:\sbx\tools\install-prereqs.ps1 -Id $id" -System -Timeout $timeout
    $out = Join-Path $dir "$id.json"
    if (-not (Wait-HostFile $out 10)) { throw "install produced no result (wsb: $($r.Output))" }
    return Read-JsonFile $out
}

# ------------------------------------------------------------------ commands
function Start-Session {
    $running = Get-RunningSandboxIds
    if (Test-Path $SessionFile) {
        $old = Read-JsonFile $SessionFile
        if ($running -contains $old.id) {
            if (-not $Restart) { throw "a sandbox session is already running ($($old.id), started $($old.started), app: $($old.appDir)). It may belong to ANOTHER Claude session that is mid-test — ask the user before using -Restart or 'stop'." }
            Invoke-Wsb @('stop', '--id', $old.id) 60 | Out-Null
            Start-Sleep -Seconds 2
            $running = Get-RunningSandboxIds
        }
        Remove-Item $SessionFile -Force
    }
    if ($running.Count) { throw "another Windows Sandbox is running (not started by this tool): $($running -join ', '). Only one sandbox can run at a time — ask the user before stopping it (wsb stop --id <id>)." }

    # Fetch prerequisites before booting, so download problems fail fast and never race the mapping
    $resolved = $null
    if ($Prereqs) { $resolved = Resolve-Prereqs $Prereqs }

    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $runDir = Join-Path $RunsDir $stamp
    foreach ($d in 'results', 'scenarios', 'steps', '_exec', '_install') { New-Item (Join-Path $runDir $d) -ItemType Directory -Force | Out-Null }

    $appDir = $null; $appExe = $null
    if ($App) {
        $full = (Resolve-Path $App).Path
        if (Test-Path $full -PathType Leaf) { $appDir = Split-Path $full -Parent; $appExe = 'C:\sbx\app\' + (Split-Path $full -Leaf) }
        else { $appDir = $full }
    }

    $esc = { param($s) [Security.SecurityElement]::Escape($s) }
    $maps = @(
        @{ h = $GuestTools; s = 'C:\sbx\tools'; ro = 'true' },
        @{ h = $CacheDir; s = 'C:\sbx\cache'; ro = 'true' },
        @{ h = $runDir; s = 'C:\sbx\work'; ro = 'false' }
    )
    if ($appDir) { $maps += @{ h = $appDir; s = 'C:\sbx\app'; ro = $(if ($AppWritable) { 'false' } else { 'true' }) } }
    $mapXml = ($maps | ForEach-Object { "<MappedFolder><HostFolder>$(& $esc $_.h)</HostFolder><SandboxFolder>$($_.s)</SandboxFolder><ReadOnly>$($_.ro)</ReadOnly></MappedFolder>" }) -join ''
    $config = "<Configuration><MappedFolders>$mapXml</MappedFolders>"
    if ($NoNetwork) { $config += '<Networking>Disable</Networking>' }
    if ($MemoryMB) { $config += "<MemoryInMB>$MemoryMB</MemoryInMB>" }
    $config += '</Configuration>'

    $t0 = Get-Date
    $r = Invoke-Wsb @('start', '--config', $config, '--raw') 180
    if ($r.ExitCode -ne 0) { throw "wsb start failed: $($r.Output)" }
    $id = ($r.Output | ConvertFrom-Json).Id

    # 1) guest ready (System context works before any desktop session exists)
    $ready = Join-Path $runDir '_exec\ready.txt'
    $deadline = (Get-Date).AddSeconds(180)
    do { Start-Sleep -Seconds 1; Invoke-Guest $id 'cmd.exe /c echo ok> C:\sbx\work\_exec\ready.txt' -System -Timeout 30 | Out-Null }
    until ((Test-Path $ready) -or (Get-Date) -gt $deadline)
    if (-not (Test-Path $ready)) { throw "sandbox $id never became ready" }

    # 2) desktop session: 'wsb connect' blocks until its window closes, so launch it detached
    Start-Process wsb.exe -ArgumentList 'connect', '--id', $id -WindowStyle Hidden
    $sess = Join-Path $runDir '_exec\session.txt'
    $deadline = (Get-Date).AddSeconds(120)
    do { Start-Sleep -Seconds 1; Invoke-Guest $id 'cmd.exe /c echo %USERNAME%> C:\sbx\work\_exec\session.txt' -Timeout 30 | Out-Null }
    until ((Test-Path $sess) -or (Get-Date) -gt $deadline)
    if (-not (Test-Path $sess)) { throw "no desktop session in sandbox $id" }
    if (-not $ShowWindow) { Start-Sleep -Milliseconds 800; Set-SandboxWindow 6 | Out-Null }   # minimize; tests keep working

    $session = [ordered]@{ id = $id; runDir = $runDir; appDir = $appDir; appExe = $appExe; started = (Get-Date -Format o); stepSeq = 0 }
    Write-Utf8 $SessionFile ($session | ConvertTo-Json)
    $agentOk = Start-Agent ([pscustomobject]$session)   # resident step agent (fast interactive steps)

    $install = $null
    if ($resolved) { $install = Install-Prereqs ([pscustomobject]$session) $Prereqs $resolved }

    Out-Result ([ordered]@{
        ok = $true; sandboxId = $id; runDir = $runDir; appDir = $appDir; guestApp = $(if ($appExe) { $appExe } else { 'C:\sbx\app' })
        bootSeconds = [int]((Get-Date) - $t0).TotalSeconds; stepAgent = $agentOk; prereqs = $install
    })
}

function Invoke-ExecCommand {
    $s = Get-Session
    if (-not $Code -and -not $File) { throw 'exec needs -Code or -File' }
    $id = New-ShortId
    $script = Join-Path $s.runDir "_exec\$id.ps1"
    $text = if ($File) { [IO.File]::ReadAllText((Resolve-Path $File).Path) } else { $Code }
    Write-GuestScript $script $text
    $timeout = if ($TimeoutSec) { $TimeoutSec } else { 300 }
    $r = Invoke-Guest $s.id "$GuestPS C:\sbx\tools\invoke.ps1 -Id $id" -System:$AsSystem -Timeout $timeout
    $out = Join-Path $s.runDir "_exec\$id.json"
    if (-not (Wait-HostFile $out 10)) { throw "no result (timed out=$($r.TimedOut), wsb: $($r.Output))" }
    Get-Content $out -Raw -Encoding UTF8
}

function Invoke-RunScenario {
    $s = Get-Session
    if (-not $Scenario -or -not (Test-Path $Scenario)) { throw 'run needs -Scenario <existing .ps1 on host>' }
    $name = ([IO.Path]::GetFileNameWithoutExtension($Scenario) -replace '[^\w\-]', '_')
    $runId = "$name-$(Get-Date -Format 'HHmmss')"
    Write-GuestScript (Join-Path $s.runDir "scenarios\$runId.ps1") ([IO.File]::ReadAllText((Resolve-Path $Scenario).Path))
    $outHost = Join-Path $s.runDir "results\$runId"
    $keep = if ($KeepOpen) { ' -KeepOpen' } else { '' }
    $timeout = if ($TimeoutSec) { $TimeoutSec } else { 600 }
    $r = Invoke-Guest $s.id "$GuestPS C:\sbx\tools\run-scenario.ps1 -Scenario C:\sbx\work\scenarios\$runId.ps1 -OutDir C:\sbx\work\results\$runId$keep" -Timeout $timeout
    if (-not (Wait-HostFile (Join-Path $outHost 'done') 15)) { throw "scenario did not finish (timed out=$($r.TimedOut), wsb: $($r.Output)). Partial output: $outHost" }
    $rep = Read-JsonFile (Join-Path $outHost 'report.json')
    Out-Result ([ordered]@{
        ok = (-not $rep.error) -and ($rep.summary.failed -eq 0); summary = $rep.summary; error = $rep.error; seconds = $rep.seconds
        failed = @($rep.tests | Where-Object { -not $_.pass })
        screenshots = @($rep.screenshots | ForEach-Object { Join-Path $outHost $_.file })
        report = (Join-Path $outHost 'report.json'); transcript = (Join-Path $outHost 'transcript.log')
    })
}

function Test-AgentAlive($Session) {
    $hb = Join-Path $Session.runDir '_exec\agent.heartbeat'
    return (Test-Path $hb) -and (((Get-Date) - (Get-Item $hb).LastWriteTime).TotalSeconds -lt 3)
}

function Start-Agent($Session) {
    Invoke-Guest $Session.id "$GuestPS C:\sbx\tools\start-agent.ps1" -Timeout 60 | Out-Null
    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-Date) -lt $deadline) { if (Test-AgentAlive $Session) { return $true }; Start-Sleep -Milliseconds 250 }
    return $false
}

function Invoke-Step {
    # Fast path: a fresh agent heartbeat proves the sandbox is alive, so skip the 'wsb list' check.
    $s = if (Test-Path $SessionFile) { Read-JsonFile $SessionFile } else { $null }
    if (-not $s -or -not (Test-AgentAlive $s)) { $s = Get-Session }
    if (-not $Action) { throw 'step needs an action: windows|tree|shot|launch|wait|focus|invoke|click|rclick|dclick|move|drag|type|keys|read|close' }
    $seq = [int]$s.stepSeq + 1
    $sessObj = Read-JsonFile $SessionFile; $sessObj.stepSeq = $seq; Write-Utf8 $SessionFile ($sessObj | ConvertTo-Json)
    $stepId = '{0:d3}-{1}' -f $seq, $Action
    $req = [ordered]@{ action = $Action }
    if ($Target) { $req.target = $Target }
    if ($ValueGiven) { $req.value = $Value }
    if ($Window) { $req.window = $Window }
    if ($X -ge 0) { $req.x = $X }; if ($Y -ge 0) { $req.y = $Y }
    if ($ToX -ge 0) { $req.toX = $ToX }; if ($ToY -ge 0) { $req.toY = $ToY }
    if ($Depth) { $req.depth = $Depth }; if ($Crop) { $req.crop = $true }; if ($NoShot) { $req.noShot = $true }
    if ($SettleMs) { $req.settleMs = $SettleMs }
    if ($TimeoutSec) { $req.timeout = $TimeoutSec }
    if ($Action -eq 'launch' -and -not $Target -and $s.appExe) { $req.target = $s.appExe }
    $dir = Join-Path $s.runDir 'steps'
    $out = Join-Path $dir "$stepId.json"
    $useAgent = (Test-AgentAlive $s) -or (Start-Agent $s)
    $reqJson = $req | ConvertTo-Json -Compress
    Write-Utf8 (Join-Path $dir "$stepId.req.json") $reqJson   # kept for the record / exec fallback
    if ($useAgent) {
        # Deliver through a guest-local inbox (mapped-folder listings are cached ~20s in the guest).
        $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($reqJson))
        $r = Invoke-Guest $s.id "cmd.exe /c echo $b64> C:\sbx\inbox\$stepId.tmp && move /y C:\sbx\inbox\$stepId.tmp C:\sbx\inbox\$stepId.b64" -Timeout 30
        $wait = if ($TimeoutSec) { $TimeoutSec + 30 } else { 90 }
        if (-not (Wait-HostFile $out $wait)) { throw "agent did not answer step $stepId within ${wait}s (UI may be blocked by a modal dialog; the next step falls back to exec mode). wsb: $($r.Output)" }
    }
    else {
        $r = Invoke-Guest $s.id "$GuestPS C:\sbx\tools\step.ps1 -StepId $stepId" -Timeout 120
        if (-not (Wait-HostFile $out 10)) { throw "step produced no result (wsb: $($r.Output))" }
    }
    $res = Read-JsonFile $out
    $res | Add-Member -NotePropertyName mode -NotePropertyValue $(if ($useAgent) { 'agent' } else { 'exec' }) -Force
    if ($res.screenshot) { $res.screenshot = Join-Path $dir $res.screenshot }
    Out-Result $res
}

# ------------------------------------------------------------------ dispatch
try {
    switch ($Command.ToLower()) {
        'start' { Start-Session }
        'status' {
            $running = Get-RunningSandboxIds
            $sess = if (Test-Path $SessionFile) { Read-JsonFile $SessionFile } else { $null }
            $alive = [bool]($sess -and $running -contains $sess.id)
            Out-Result ([ordered]@{ running = @($running); session = $sess; sessionAlive = $alive; stepAgent = $(if ($alive) { Test-AgentAlive $sess } else { $false }); cache = @(Get-ChildItem $CacheDir -Name) })
        }
        'exec' { Invoke-ExecCommand }
        'run' { Invoke-RunScenario }
        'step' { Invoke-Step }
        'install' { $s = Get-Session; if (-not $Prereqs) { throw 'install needs -Prereqs' }; Out-Result (Install-Prereqs $s $Prereqs) }
        'cache' { if (-not $Prereqs) { throw 'cache needs -Prereqs' }; Out-Result @{ ok = $true; items = (Resolve-Prereqs $Prereqs) } }
        'show' { Out-Result @{ ok = (Set-SandboxWindow 9) } }
        'hide' { Out-Result @{ ok = (Set-SandboxWindow 6) } }
        'stop' {
            $s = if (Test-Path $SessionFile) { Read-JsonFile $SessionFile } else { $null }
            if (-not $s) { throw 'no session to stop (other sandboxes are left alone on purpose)' }
            Invoke-Wsb @('stop', '--id', $s.id) 60 | Out-Null
            Remove-Item $SessionFile -Force
            Out-Result ([ordered]@{ ok = $true; stopped = $s.id; runDir = $s.runDir })
        }
        default { (Get-Content $PSCommandPath -TotalCount 19 | Select-Object -Skip 1) -join "`n" | Write-Host }
    }
}
catch {
    Out-Result ([ordered]@{ ok = $false; error = "$($_.Exception.Message)" })
    exit 1
}
