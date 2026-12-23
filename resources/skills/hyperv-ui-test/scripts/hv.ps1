# hyperv-ui-test host controller. Prints JSON. Run with pwsh (or powershell.exe 5.1).
#   hv.ps1 config  [-Root <folder>] [-VSwitch <name>]  (not -Switch: $switch is a PowerShell automatic variable)
#   hv.ps1 base    -Name <base> -SourceVM <vm> | -SourceVhd <path>  [-User admin -Password admin]
#   hv.ps1 create  -Name <env> -Base <base> [-App <folder|exe>] [-Prereqs desktop:10.0,vcredist] [-Install <setup> -InstallArgs '...'] [-MemoryGB 4] [-Cpu 4]
#   hv.ps1 list | status [-Name <env>]
#   hv.ps1 start   -Name <env> [-Wait [-TimeoutSec 7200]] [-Lease <t>] [-Force]
#                  take the env (prints a lease token), revert to 'ready', refresh tools, restart agent.
#                  Busy -> error, or with -Wait join the env's FIFO queue and block until it is yours.
#                  -Lease <own token> reverts an env you already hold. -Force takes it from a live holder.
#   Every command below except screen needs -Lease <token from start>:
#   hv.ps1 step    <action> -Name <env> -Lease <t> [...]  windows|tree|shot|launch|wait|focus|invoke|click|rclick|dclick|move|drag|type|keys|read|close
#   hv.ps1 run     -Name <env> -Lease <t> -Scenario <file> [-KeepOpen] [-TimeoutSec 600]
#   hv.ps1 exec    -Name <env> -Lease <t> -Code '...' | -File <ps1> [-Desktop]
#   hv.ps1 push    -Name <env> -Lease <t> -Path <host path> [-Dest C:\sbx\app]
#   hv.ps1 pull    -Name <env> -Lease <t> -Path <guest path>
#   hv.ps1 screen  -Name <env>                   console image from the host (works even if the agent is dead)
#   hv.ps1 stop    -Name <env> -Lease <t>        turn off + release; the next queued session gets it
#   hv.ps1 remove  -Name <env>  |  remove-base -Name <base>
# Lease liveness: a lease dies with the Claude Code process that took it (CLAUDE_PID), a queue entry dies with
# its waiting hv process. A live but idle holder is never evicted automatically (that needs the user + -Force).
[CmdletBinding()]
param(
    [Parameter(Position = 0)][string]$Command = 'status',
    [Parameter(Position = 1)][string]$Action,
    [string]$Name, [string]$Base, [string]$SourceVM, [string]$SourceVhd, [string]$User = 'admin', [string]$Password = 'admin',
    [string]$Root, [string]$VSwitch,
    [string]$App, [string[]]$Prereqs = @(), [string]$Install, [string]$InstallArgs = '/quiet /norestart',
    [int]$MemoryGB = 4, [int]$Cpu = 4, [switch]$Force,
    [string]$Window, [string]$Target, [string]$Value, [int]$X = -1, [int]$Y = -1, [int]$ToX = -1, [int]$ToY = -1,
    [int]$Depth, [switch]$Crop, [switch]$NoShot, [int]$SettleMs, [int]$TimeoutSec, [switch]$Medium,
    [string]$Scenario, [switch]$KeepOpen, [string]$Code, [string]$File, [switch]$Desktop,
    [string]$Path, [string]$Dest = 'C:\sbx\app',
    [string]$Lease, [switch]$Wait
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$ValueGiven = $PSBoundParameters.ContainsKey('Value')

$Home2 = if ($env:HYPERV_UI_TEST_HOME) { $env:HYPERV_UI_TEST_HOME } else { Join-Path $env:USERPROFILE '.hyperv-ui-test' }
$ConfigFile = Join-Path $Home2 'config.json'
$CatalogFile = Join-Path $Home2 'catalog.json'
$StateDir = Join-Path $Home2 'state'
$RunsDir = Join-Path $Home2 'runs'
$QueueDir = Join-Path $Home2 'queue'
$LockDir = Join-Path $Home2 'locks'
$SkillDir = Split-Path $PSScriptRoot
# Guest scripts (shared with sandbox-ui-test): the copy installed with this skill, then a sibling
# sandbox-ui-test skill, then the original Claude location.
$GuestTools = @(
    (Join-Path $PSScriptRoot 'guest'),
    (Join-Path (Split-Path (Split-Path $PSScriptRoot)) 'sandbox-ui-test\scripts\guest'),
    (Join-Path $env:USERPROFILE '.claude\skills\sandbox-ui-test\scripts\guest')
) | Where-Object { Test-Path (Join-Path $_ 'UiDriver.psm1') } | Select-Object -First 1
if (-not $GuestTools) { $GuestTools = Join-Path $PSScriptRoot 'guest' }
$CacheDir = Join-Path $env:USERPROFILE '.sandbox-ui-test\cache'                           # shared download cache
$Tag = 'hyperv-ui-test env'
# Test-only: HV_TEST_FAKE_VM=1 skips every VM operation so the lease/queue logic can be exercised against a
# throwaway HYPERV_UI_TEST_HOME catalog. Never set it for real use.
$FakeVm = $env:HV_TEST_FAKE_VM -eq '1'
New-Item $Home2, $StateDir, $RunsDir, $QueueDir, $LockDir -ItemType Directory -Force | Out-Null

# ------------------------------------------------------------------ helpers
$script:OthersWaiting = 0   # set by Use-Lease: sessions queued behind the holder
function Out-Result($o) {
    if ($script:OthersWaiting -gt 0) {
        $msg = "$($script:OthersWaiting) other session(s) are waiting for this environment. Finish and run 'stop' as soon as you are done; don't hold it while doing other work."
        if ($o -is [Collections.IDictionary]) { $o['othersWaiting'] = $script:OthersWaiting; $o['pleaseStop'] = $msg }
        else { $o | Add-Member -NotePropertyName othersWaiting -NotePropertyValue $script:OthersWaiting -Force; $o | Add-Member -NotePropertyName pleaseStop -NotePropertyValue $msg -Force }
    }
    $o | ConvertTo-Json -Depth 8
}
function Read-Json($p) { Get-Content $p -Raw -Encoding UTF8 | ConvertFrom-Json }
function Write-Json($p, $o) { [IO.File]::WriteAllText($p, ($o | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($false))) }

function Get-Config {
    $c = if (Test-Path $ConfigFile) { Read-Json $ConfigFile } else { [pscustomobject]@{} }
    if (-not $c.root) { $c | Add-Member -NotePropertyName root -NotePropertyValue (Join-Path (Get-VMHost).VirtualMachinePath 'hyperv-ui-test') -Force }
    if (-not $c.switch) { $c | Add-Member -NotePropertyName switch -NotePropertyValue 'Default Switch' -Force }
    $c
}
function Get-Catalog {
    $c = if (Test-Path $CatalogFile) { Read-Json $CatalogFile } else { [pscustomobject]@{ bases = @(); envs = @() } }
    [pscustomobject]@{ bases = @($c.bases | Where-Object { $_ }); envs = @($c.envs | Where-Object { $_ }) }
}
function Save-Catalog($c) { Write-Json $CatalogFile $c }
function Need-Name([string]$what = 'environment') {
    # Names are never invented by the tool: the agent must ask the user and pass the answer.
    if (-not $Name) { throw "-Name is required. Ask the user what to call this $what (no default is ever chosen automatically)." }
}
function Get-BaseRec([string]$n) {
    $b = (Get-Catalog).bases | Where-Object { $_.name -eq $n }
    if (-not $b) { throw "unknown base '$n'. Known: $(((Get-Catalog).bases.name) -join ', ')" }
    $b
}
function Get-EnvRec([string]$n) {
    $e = (Get-Catalog).envs | Where-Object { $_.name -eq $n }
    if (-not $e) { throw "unknown environment '$n'. Known: $(((Get-Catalog).envs.name) -join ', '). Ask the user which one to use." }
    if ($FakeVm) { return $e }
    $vm = Get-VM -Name $e.vm -ErrorAction SilentlyContinue
    if (-not $vm) { throw "VM '$($e.vm)' for environment '$n' no longer exists (deleted outside this tool?). 'remove -Name $n' cleans the catalog." }
    if ($vm.Notes -notlike "$Tag*") { throw "VM '$($e.vm)' is not tagged as a $Tag; refusing to touch it." }
    $e
}
function New-Cred($baseRec) { New-Object PSCredential($baseRec.user, (ConvertTo-SecureString $baseRec.password -AsPlainText -Force)) }
function Get-FreeRamGB { [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 1) }

function Wait-PSDirect([string]$vm, $cred, [int]$timeout = 240) {
    $t = [Diagnostics.Stopwatch]::StartNew()
    while ($t.Elapsed.TotalSeconds -lt $timeout) {
        try { Invoke-Command -VMName $vm -Credential $cred -ErrorAction Stop { 1 } | Out-Null; return } catch { Start-Sleep 2 }
    }
    throw "PowerShell Direct to '$vm' not ready after ${timeout}s (wrong guest credentials, or the guest is stuck: 'screen' shows it)"
}

function Restart-Agent($session, [int]$timeout = 90) {
    # Kill any agent (a restored checkpoint may run old code), start the logon task, and wait for a heartbeat
    # newer than the restart. A heartbeat file restored from the checkpoint never counts.
    $ok = Invoke-Command -Session $session -ArgumentList $timeout {
        param($timeout)
        Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*agent.ps1*' } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        $since = Get-Date
        Start-ScheduledTask -TaskName 'sbx-agent'
        $w = [Diagnostics.Stopwatch]::StartNew()
        while ($w.Elapsed.TotalSeconds -lt $timeout) {
            $hb = Get-Content C:\sbx\work\_exec\agent.heartbeat -Raw -ErrorAction SilentlyContinue
            if ($hb -and ([datetime]$hb.Trim()) -gt $since) { return $true }
            Start-Sleep -Milliseconds 300
        }
        $false
    }
    if (-not $ok) { throw 'agent did not start in the guest desktop session (is autologon working? check with screen)' }
}

function Sync-Tools($session) {
    if (-not (Test-Path $GuestTools)) { throw "guest scripts not found at $GuestTools (the sandbox-ui-test skill provides them)" }
    Invoke-Command -Session $session { New-Item C:\sbx\tools -ItemType Directory -Force | Out-Null }
    Copy-Item "$GuestTools\*" -Destination 'C:\sbx\tools' -ToSession $session -Recurse -Force
}

function Get-State([string]$n) { $p = Join-Path $StateDir "$n.json"; if (Test-Path $p) { Read-Json $p } else { $null } }
function Set-State([string]$n, $o) { Write-Json (Join-Path $StateDir "$n.json") $o }
function Remove-State([string]$n) { Remove-Item (Join-Path $StateDir "$n.json") -ErrorAction SilentlyContinue }

# ------------------------------------------------------------------ lease + queue
# state\<env>.json = the lease: { lease, status starting|ready, session, label, holderPid/holderStamp (the agent
# process: CLAUDE_PID, else found up the process tree), starterPid/starterStamp (the hv start process while starting), since, lastUsed, runDir, stepSeq }
# queue\<env>.json = FIFO waiters: [{ ticket, session, label, waiterPid, waiterStamp, since }]
# Every read-modify-write of both files happens under locks\<env>.lock (an exclusive file handle, which the OS
# releases if the process dies).
function Lock-Env([string]$n) {
    $p = Join-Path $LockDir "$n.lock"; $t = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        try { return [IO.File]::Open($p, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
        catch [IO.IOException] {
            if ($t.Elapsed.TotalSeconds -gt 60) { throw "could not lock environment '$n' for 60s (another hv call is holding it)" }
            Start-Sleep -Milliseconds 50
        }
    }
}
function Get-ProcStamp([int]$id) { try { (Get-Process -Id $id -ErrorAction Stop).StartTime.ToUniversalTime().Ticks.ToString() } catch { $null } }
function Test-ProcAlive($id, $stamp) {
    if (-not $id) { return $true }                       # unknown owner process: can't tell, assume alive
    $p = Get-Process -Id ([int]$id) -ErrorAction SilentlyContinue
    if (-not $p) { return $false }
    if (-not $stamp) { return $true }
    try { return ($p.StartTime.ToUniversalTime().Ticks.ToString() -eq "$stamp") } catch { return $true }   # pid reuse check
}
# The AI CLI processes that own a session (native exe names). Anything else on the way up (shells,
# per-command helpers, terminals, explorer) is passed through and never becomes the owner: a short-lived
# helper would end the lease too early, a terminal or explorer would keep it forever.
$AgentNames = @('codex', 'agy', 'opencode', 'claude')
function Find-AgentProcess {
    # Codex, agy and opencode set no CLAUDE_PID: walk up to the agent that ran this script, so the lease ends
    # when that agent exits. Stops when a parent is younger than its child (its pid was reused) or at the top;
    # no agent found = $null (the caller then warns that the lease must be released by hand).
    if ($env:HV_TEST_NO_AGENT -eq '1') { return $null }
    $cur = Get-CimInstance Win32_Process -Filter "ProcessId=$PID" -ErrorAction SilentlyContinue
    for ($i = 0; $cur -and $i -lt 24; $i++) {
        if ($cur.ParentProcessId -le 4) { return $null }
        $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($cur.ParentProcessId)" -ErrorAction SilentlyContinue
        if (-not $parent -or -not $parent.CreationDate -or $parent.CreationDate -gt $cur.CreationDate) { return $null }
        if ($AgentNames -contains [IO.Path]::GetFileNameWithoutExtension($parent.Name).ToLower()) { return $parent }
        $cur = $parent
    }
    $null
}
function Get-Caller {
    $hp = if ($env:CLAUDE_PID -match '^\d+$') { [int]$env:CLAUDE_PID } else { $null }
    if (-not $hp) {
        $agent = Find-AgentProcess
        if ($agent) {
            $st = Get-ProcStamp $agent.ProcessId
            $nm = [IO.Path]::GetFileNameWithoutExtension($agent.Name)
            return [pscustomobject]@{ session = "$($nm):$($agent.ProcessId):$st"; label = (Get-Location).Path
                                      holderPid = [int]$agent.ProcessId; holderStamp = $st; tracked = $nm }
        }
    }
    [pscustomobject]@{ session = $env:CLAUDE_CODE_SESSION_ID; label = (Get-Location).Path
                       holderPid = $hp; holderStamp = $(if ($hp) { Get-ProcStamp $hp } else { $null })
                       tracked = $(if ($hp) { 'claude' } else { $null }) }
}
function Get-Queue([string]$n) { $p = Join-Path $QueueDir "$n.json"; if (Test-Path $p) { @(Read-Json $p | Where-Object { $_ }) } else { @() } }
function Save-Queue([string]$n, $q) {
    $p = Join-Path $QueueDir "$n.json"
    if (@($q).Count) { [IO.File]::WriteAllText($p, (ConvertTo-Json -InputObject @($q) -Depth 5), (New-Object Text.UTF8Encoding($false))) }
    else { Remove-Item $p -ErrorAction SilentlyContinue }
}
function Get-HolderLabel($st) { if ($st.label) { $st.label } else { $st.owner } }
function Test-HolderAlive($st, [string]$n) {
    if (-not $st) { return $false }
    if (-not $st.lease) {
        # Legacy record from before leases (written by an older hv.ps1 that a session may still be using):
        # it holds the env for as long as the VM runs, like the old tool did. No token is needed to use it.
        if ($FakeVm) { return $env:HV_TEST_FAKE_LEGACY_RUNNING -eq '1' }
        $e = (Get-Catalog).envs | Where-Object { $_.name -eq $n }
        return [bool]($e -and (Get-VM -Name $e.vm -ErrorAction SilentlyContinue).State -eq 'Running')
    }
    if ($st.status -eq 'starting' -and $st.starterPid -and -not (Test-ProcAlive $st.starterPid $st.starterStamp)) { return $false }
    Test-ProcAlive $st.holderPid $st.holderStamp
}
function Sync-Lease([string]$n) {
    # Call under Lock-Env. Drops a dead holder and dead waiters, returns what is left.
    $notes = @()
    $st = Get-State $n
    if ($st -and -not (Test-HolderAlive $st $n)) {
        Remove-State $n; $notes += "released the lease of '$(Get-HolderLabel $st)': the session or start process that held it has ended"; $st = $null
    }
    $q = @(Get-Queue $n); $live = @($q | Where-Object { Test-ProcAlive $_.waiterPid $_.waiterStamp })
    if ($live.Count -ne $q.Count) { Save-Queue $n $live; $notes += "dropped $($q.Count - $live.Count) queue entr(ies) whose waiting process has ended" }
    [pscustomobject]@{ state = $st; queue = $live; notes = $notes }
}
function Get-IdleMinutes($st) { if ($st.lastUsed) { [math]::Round(((Get-Date) - [datetime]$st.lastUsed).TotalMinutes, 1) } else { $null } }
function Get-OwnHint($st, $me) {
    if ($me.session -and $st.session -eq $me.session) {
        " This lease belongs to THIS Claude session (lease $($st.lease)). If you started it yourself, pass -Lease $($st.lease). If a parallel subagent of yours holds it, don't touch it: queue with 'start -Wait'."
    } else { '' }
}
function Format-Busy($s, $me) {
    $st = $s.state
    $msg = if ($st) { "environment '$Name' is in use by '$(Get-HolderLabel $st)' since $($st.since) (last used $(Get-IdleMinutes $st) min ago, status $($st.status))." + (Get-OwnHint $st $me) }
           else { "environment '$Name' is free, but $($s.queue.Count) session(s) are queued ahead of you." }
    $msg + " $($s.queue.Count) waiting. To queue for it, run 'start -Name $Name -Wait' as a background command: it exits once the environment is yours. Only use -Force if the user says so."
}
function Use-Lease([switch]$Bump) {
    # Gate for every command that touches a started env: the caller must present the current lease token.
    Need-Name
    $e = Get-EnvRec $Name; $me = Get-Caller
    $lk = Lock-Env $Name
    try {
        $s = Sync-Lease $Name; $st = $s.state
        if (-not $st) { throw "environment '$Name' has no lease holder (not started, stopped, or the holder's session ended). Run 'start -Name $Name' first." }
        if (-not $st.lease) {
            # legacy holder (started by an older hv.ps1): keep the old token-free behaviour until it stops
            $st | Add-Member -NotePropertyName lastUsed -NotePropertyValue (Get-Date -Format o) -Force
            if ($Bump) { $st.stepSeq = [int]$st.stepSeq + 1 }
            Set-State $Name $st; $script:OthersWaiting = @($s.queue).Count
            $lk.Dispose(); $lk = $null
            if (-not $FakeVm -and (Get-VM -Name $e.vm).State -ne 'Running') { throw "environment '$Name' is not running." }
            return [pscustomobject]@{ env = $e; base = (Get-BaseRec $e.base); state = $st }
        }
        if (-not $Lease) {
            $own = Get-OwnHint $st $me
            if ($own) { throw "-Lease is required.$own" }
            throw "-Lease is required (from 'start'). '$Name' is held by '$($st.label)' since $($st.since)."
        }
        if ($st.lease -ne $Lease) { throw "lease '$Lease' is no longer valid for '$Name': it was stopped, or taken over by '$($st.label)' since $($st.since). Stop using this environment; run 'start -Name $Name -Wait' to queue for it." }
        if ($st.status -ne 'ready') { throw "environment '$Name' is still starting" }
        $st.lastUsed = (Get-Date -Format o)
        if ($Bump) { $st.stepSeq = [int]$st.stepSeq + 1 }
        Set-State $Name $st; $script:OthersWaiting = @($s.queue).Count   # only the verified holder is told
    } finally { if ($lk) { $lk.Dispose() } }
    if (-not $FakeVm -and (Get-VM -Name $e.vm).State -ne 'Running') { throw "environment '$Name' is not running (turned off outside this tool?). 'start -Name $Name -Lease $Lease' reverts and restarts it." }
    [pscustomobject]@{ env = $e; base = (Get-BaseRec $e.base); state = $st }
}

# Runs a script file in the logged-in desktop session through a one-off scheduled task (no shared slot, so two
# calls never pick up each other's script). invoke.ps1 writes C:\sbx\work\_exec\<id>.json when it is done.
$DesktopTask = {
    param($id, $user)
    $a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File C:\sbx\tools\invoke.ps1 -Id $id"
    $p = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$user" -LogonType Interactive -RunLevel Highest
    Register-ScheduledTask -TaskName "sbx-exec-$id" -Action $a -Principal $p -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::FromHours(2))) -Force | Out-Null
    Start-ScheduledTask -TaskName "sbx-exec-$id"
}
function New-RunId([string]$prefix) { '{0}-{1}-{2}' -f $prefix, (Get-Date -Format 'HHmmssfff'), ([guid]::NewGuid().ToString('N').Substring(0, 4)) }

function Send-Step([string]$vm, $cred, $req, [string]$stepId, [string]$outDir) {
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($req | ConvertTo-Json -Compress)))
    $wait = if ($req.timeout) { [int]$req.timeout + 30 } else { 90 }
    $r = Invoke-Command -VMName $vm -Credential $cred -ArgumentList $stepId, $b64, $wait {
        param($id, $b64, $wait)
        $tmp = "C:\sbx\inbox\$id.tmp"; [IO.File]::WriteAllText($tmp, $b64); Move-Item $tmp "C:\sbx\inbox\$id.b64" -Force
        $out = "C:\sbx\work\steps\$id.json"; $t = [Diagnostics.Stopwatch]::StartNew()
        while (-not (Test-Path $out) -and $t.Elapsed.TotalSeconds -lt $wait) { Start-Sleep -Milliseconds 50 }
        if (-not (Test-Path $out)) { return @{ json = $null } }
        Start-Sleep -Milliseconds 30
        $json = [IO.File]::ReadAllText($out); $res = $json | ConvertFrom-Json
        # base64 string, never byte[]: remoting enumerates a byte[] element by element (6MB -> ~22s)
        $png = if ($res.screenshot) { [Convert]::ToBase64String([IO.File]::ReadAllBytes((Join-Path 'C:\sbx\work\steps' $res.screenshot))) } else { $null }
        @{ json = $json; png = $png }
    }
    if (-not $r.json) { throw "agent did not answer step $stepId within ${wait}s (a modal dialog may block the UI: try 'screen', or 'start' again to reset)" }
    $res = $r.json | ConvertFrom-Json
    New-Item $outDir -ItemType Directory -Force | Out-Null
    if ($r.png) { $p = Join-Path $outDir $res.screenshot; [IO.File]::WriteAllBytes($p, [Convert]::FromBase64String($r.png)); $res.screenshot = $p }
    $res
}

function Resolve-PrereqFiles([string[]]$list) {
    New-Item $CacheDir -ItemType Directory -Force | Out-Null
    function Get-Cached([string]$url, [string]$leaf) {
        $f = Join-Path $CacheDir $leaf
        if (-not (Test-Path $f)) {
            $tmp = Join-Path $env:TEMP "$leaf.$PID.part"
            Invoke-WebRequest -Uri $url -OutFile $tmp -UseBasicParsing
            Move-Item $tmp $f -Force
        }
        $f
    }
    $items = @()
    foreach ($p in ($list | ForEach-Object { $_ -split ',' } | Where-Object { $_ })) {
        $kind, $ver = $p.Trim() -split ':', 2
        switch ($kind.ToLower()) {
            { $_ -in 'dotnet', 'desktop', 'aspnet' } {
                if (-not $ver) { throw "$kind needs a channel, e.g. ${kind}:8.0" }
                $items += @{ name = "dotnet-$ver"; kind = 'dotnet-zip'; host = (Get-Cached "https://aka.ms/dotnet/$ver/dotnet-runtime-win-x64.zip" "dotnet-runtime-$ver-win-x64.zip") }
                if ($kind -eq 'desktop') { $items += @{ name = "desktop-$ver"; kind = 'dotnet-zip'; host = (Get-Cached "https://aka.ms/dotnet/$ver/windowsdesktop-runtime-win-x64.zip" "windowsdesktop-runtime-$ver-win-x64.zip") } }
                if ($kind -eq 'aspnet') { $items += @{ name = "aspnet-$ver"; kind = 'dotnet-zip'; host = (Get-Cached "https://aka.ms/dotnet/$ver/aspnetcore-runtime-win-x64.zip" "aspnetcore-runtime-$ver-win-x64.zip") } }
            }
            'vcredist' {
                $arch = if ($ver -eq 'x86') { 'x86' } else { 'x64' }
                $items += @{ name = "vcredist-$arch"; kind = 'exe'; host = (Get-Cached "https://aka.ms/vs/17/release/vc_redist.$arch.exe" "vc_redist.$arch.exe"); args = '/install /quiet /norestart' }
            }
            default {
                if (-not (Test-Path $p)) { throw "unknown prereq '$p' (desktop:X, dotnet:X, aspnet:X, vcredist[:x86], or a path to .msi/.exe/.zip)" }
                $ext = [IO.Path]::GetExtension($p).ToLower()
                $k = switch ($ext) { '.msi' { 'msi' } '.zip' { 'zip' } '.exe' { 'exe' } default { throw "unsupported prereq file $p" } }
                $i = @{ name = (Split-Path $p -Leaf); kind = $k; host = (Resolve-Path $p).Path }
                if ($k -eq 'zip') { $i.dest = "C:\sbx\opt\$([IO.Path]::GetFileNameWithoutExtension($p))" }
                if ($k -eq 'exe') { $i.args = '/quiet /norestart' }
                $items += $i
            }
        }
    }
    $items
}

# ------------------------------------------------------------------ commands
function Invoke-Config {
    $c = Get-Config
    if ($Root) { $c.root = $Root }
    if ($VSwitch) { if (-not (Get-VMSwitch -Name $VSwitch -ErrorAction SilentlyContinue)) { throw "no vSwitch '$VSwitch'" }; $c.switch = $VSwitch }
    Write-Json $ConfigFile $c
    Out-Result $c
}

function Invoke-Base {
    Need-Name 'base image'
    $cfg = Get-Config; $cat = Get-Catalog
    if ($cat.bases | Where-Object { $_.name -eq $Name }) { throw "base '$Name' already exists" }
    $dir = Join-Path $cfg.root 'bases'; New-Item $dir -ItemType Directory -Force | Out-Null
    $vhd = Join-Path $dir "$Name.vhdx"
    if (Test-Path $vhd) { throw "$vhd already exists" }
    $sw = [Diagnostics.Stopwatch]::StartNew(); $tl = [ordered]@{}
    if ($SourceVM) {
        $src = Get-VM -Name $SourceVM
        if ($src.State -ne 'Off') { throw "source VM '$SourceVM' is $($src.State). Ask the user to shut it down first (its disk is copied, never modified)." }
        $SourceVhd = (Get-VMHardDiskDrive -VM $src | Select-Object -First 1).Path
    }
    if (-not $SourceVhd) { throw 'base needs -SourceVM or -SourceVhd' }
    $info = Get-VHD -Path $SourceVhd
    if ($info.ParentPath) { Convert-VHD -Path $SourceVhd -DestinationPath $vhd -VHDType Dynamic }   # merges the checkpoint chain
    else { Copy-Item $SourceVhd $vhd }
    $tl.copied = [int]$sw.Elapsed.TotalSeconds

    $tmpName = "hvbase-$Name"
    $vm = New-VM -Name $tmpName -Generation 2 -VHDPath $vhd -Path (Join-Path $cfg.root 'bases') -SwitchName $cfg.switch -MemoryStartupBytes 4GB
    try {
        Set-VM -VM $vm -ProcessorCount 4 -AutomaticCheckpointsEnabled $false -StaticMemory
        Set-VMFirmware -VM $vm -EnableSecureBoot On -SecureBootTemplate MicrosoftWindows
        Get-VMIntegrationService -VM $vm | Where-Object { -not $_.Enabled } | Enable-VMIntegrationService
        $cred = New-Object PSCredential($User, (ConvertTo-SecureString $Password -AsPlainText -Force))
        Start-VM -VM $vm
        Wait-PSDirect $tmpName $cred
        $tl.booted = [int]$sw.Elapsed.TotalSeconds
        $s = New-PSSession -VMName $tmpName -Credential $cred
        Sync-Tools $s
        Invoke-Command -Session $s -FilePath (Join-Path $PSScriptRoot 'guest-bake.ps1') -ArgumentList $User, $Password | Out-Null
        Invoke-Command -Session $s { Restart-Computer -Force }   # graceful: a hard reset loses fresh registry writes
        Remove-PSSession $s -ErrorAction SilentlyContinue
        Start-Sleep 8; Wait-PSDirect $tmpName $cred
        $s = New-PSSession -VMName $tmpName -Credential $cred
        $probe = Invoke-Command -Session $s {
            $w = [Diagnostics.Stopwatch]::StartNew()
            while ($w.Elapsed.TotalSeconds -lt 120) {
                $hb = Get-Item C:\sbx\work\_exec\agent.heartbeat -ErrorAction SilentlyContinue
                if ($hb -and ((Get-Date) - $hb.LastWriteTime).TotalSeconds -lt 3) { break }
                Start-Sleep 1
            }
            [pscustomobject]@{ explorer = [bool](Get-Process explorer -ErrorAction SilentlyContinue); agent = [bool]($hb -and ((Get-Date) - $hb.LastWriteTime).TotalSeconds -lt 3); os = (Get-CimInstance Win32_OperatingSystem).Caption + ' ' + [Environment]::OSVersion.Version }
        }
        if (-not ($probe.explorer -and $probe.agent)) { throw "after reboot: autologon desktop=$($probe.explorer) agent=$($probe.agent). Wrong -User/-Password? Check with: vm-thumb.ps1 -VMName $tmpName" }
        $tl.baked = [int]$sw.Elapsed.TotalSeconds
        Invoke-Command -Session $s { Get-ChildItem C:\sbx\work, C:\sbx\inbox -Recurse -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue }
        Remove-PSSession $s -ErrorAction SilentlyContinue
        Stop-VM -VM $vm -Force   # graceful shutdown through the integration service
    }
    finally {
        $t = Get-VM -Name $tmpName -ErrorAction SilentlyContinue
        if ($t) { if ($t.State -ne 'Off') { Stop-VM -VM $t -TurnOff -Force -ErrorAction SilentlyContinue }; Remove-VM -VM $t -Force }
        Remove-Item (Join-Path (Join-Path $cfg.root 'bases') $tmpName) -Recurse -Force -ErrorAction SilentlyContinue
    }
    Set-ItemProperty $vhd -Name IsReadOnly -Value $true   # any write to a parent breaks every child
    $rec = [pscustomobject]@{ name = $Name; vhd = $vhd; user = $User; password = $Password; source = $(if ($SourceVM) { "VM $SourceVM" } else { $SourceVhd }); os = $probe.os; created = (Get-Date -Format o) }
    $cat.bases = @($cat.bases) + $rec; Save-Catalog $cat
    $tl.total = [int]$sw.Elapsed.TotalSeconds
    Out-Result ([ordered]@{ ok = $true; base = ($rec | Select-Object name, vhd, user, source, os, created); seconds = $tl })
}

function Invoke-Create {
    Need-Name 'test environment (it becomes the Hyper-V VM name)'
    if (-not $Base) { throw "-Base is required. Known bases: $(((Get-Catalog).bases.name) -join ', ')" }
    $cfg = Get-Config; $cat = Get-Catalog; $b = Get-BaseRec $Base
    if ($cat.envs | Where-Object { $_.name -eq $Name }) { throw "environment '$Name' already exists" }
    if (Get-VM -Name $Name -ErrorAction SilentlyContinue) { throw "a Hyper-V VM named '$Name' already exists (not created by this tool?). Ask the user for another name." }
    $free = Get-FreeRamGB
    if ($free -lt $MemoryGB + 0.5) { throw "only $free GB RAM free; a $MemoryGB GB VM won't start. Lower -MemoryGB or stop other VMs (ask the user)." }
    $items = Resolve-PrereqFiles $Prereqs
    $sw = [Diagnostics.Stopwatch]::StartNew(); $tl = [ordered]@{}
    $envDir = Join-Path (Join-Path $cfg.root 'envs') $Name
    New-Item $envDir -ItemType Directory -Force | Out-Null
    $disk = Join-Path $envDir 'disk.vhdx'
    New-VHD -Path $disk -ParentPath $b.vhd -Differencing | Out-Null
    $vm = New-VM -Name $Name -Generation 2 -VHDPath $disk -Path (Join-Path $cfg.root 'envs') -SwitchName $cfg.switch -MemoryStartupBytes ([int64]$MemoryGB * 1GB)
    Set-VM -VM $vm -ProcessorCount $Cpu -AutomaticCheckpointsEnabled $false -CheckpointType Standard -StaticMemory -AutomaticStartAction Nothing -Notes "$Tag (base=$Base)"
    Set-VMFirmware -VM $vm -EnableSecureBoot On -SecureBootTemplate MicrosoftWindows
    Set-VMVideo -VM $vm -HorizontalResolution 1920 -VerticalResolution 1080 -ResolutionType Single -ErrorAction SilentlyContinue
    Get-VMIntegrationService -VM $vm | Where-Object { -not $_.Enabled } | Enable-VMIntegrationService
    $cred = New-Cred $b
    $log = @()
    try {
        Start-VM -VM $vm
        Wait-PSDirect $Name $cred
        $tl.booted = [int]$sw.Elapsed.TotalSeconds
        $s = New-PSSession -VMName $Name -Credential $cred
        Sync-Tools $s
        # Unique hostname so environments can run side by side (applied by the reboot below).
        # ASCII part of the name (Korean names have little or none) + a random suffix, max 15 chars.
        $core = ($Name.ToUpper() -replace '[^A-Z0-9]', '')
        $core = $core.Substring(0, [Math]::Min(7, $core.Length))
        $rnd = -join ((48..57) + (65..90) | Get-Random -Count 4 | ForEach-Object { [char]$_ })
        $hn = if ($core) { "HV-$core-$rnd" } else { "HV-$rnd" }
        Invoke-Command -Session $s -ArgumentList $hn { param($hn) Rename-Computer -NewName $hn -Force -WarningAction SilentlyContinue; Set-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon' DefaultDomainName $hn }
        if ($items) {
            $guestItems = foreach ($i in $items) {
                $leaf = Split-Path $i.host -Leaf
                Copy-Item $i.host -Destination "C:\sbx\cache\$leaf" -ToSession $s -Force
                $g = @{ name = $i.name; kind = $i.kind; file = "C:\sbx\cache\$leaf" }; if ($i.args) { $g.args = $i.args }; if ($i.dest) { $g.dest = $i.dest }; $g
            }
            $rj = Invoke-Command -Session $s -ArgumentList (@{ items = @($guestItems) } | ConvertTo-Json -Depth 4) {
                param($j)
                New-Item C:\sbx\work\_install -ItemType Directory -Force | Out-Null
                [IO.File]::WriteAllText('C:\sbx\work\_install\create.req.json', $j)
                & C:\sbx\tools\install-prereqs.ps1 -Id create *> $null
                Get-Content C:\sbx\work\_install\create.json -Raw -ErrorAction SilentlyContinue
            }
            $pr = $rj | ConvertFrom-Json
            $log += @($pr.items | ForEach-Object { "$($_.name): ok=$($_.ok) exit=$($_.exitCode) $($_.seconds)s $($_.message)" })
            if (-not $pr.ok) { throw "prerequisite install failed: $($log -join '; ')" }
            $tl.prereqs = [int]$sw.Elapsed.TotalSeconds
        }
        if ($App) {
            $ai = Get-Item $App
            $src = if ($ai.PSIsContainer) { Join-Path $ai.FullName '*' } else { $ai.FullName }
            Copy-Item $src -Destination 'C:\sbx\app' -ToSession $s -Recurse -Force
            $tl.app = [int]$sw.Elapsed.TotalSeconds
        }
        if ($Install) {
            $leaf = Split-Path $Install -Leaf
            Copy-Item $Install -Destination "C:\sbx\cache\$leaf" -ToSession $s -Force
            $rc = Invoke-Command -Session $s -ArgumentList "C:\sbx\cache\$leaf", $InstallArgs {
                param($f, $a)
                if ($f -like '*.msi') { (Start-Process msiexec -ArgumentList "/i `"$f`" $a /l*v C:\sbx\work\results\install.log" -Wait -PassThru).ExitCode }
                else { (Start-Process $f -ArgumentList $a -Wait -PassThru).ExitCode }
            }
            $log += "installer $leaf exit=$rc"
            if ($rc -notin 0, 3010, 1641) { throw "installer $leaf failed with exit code $rc (log: C:\sbx\work\results\install.log for MSI). If it has no silent mode, create without -Install, then drive the wizard with step." }
            $tl.install = [int]$sw.Elapsed.TotalSeconds
        }
        Invoke-Command -Session $s { Restart-Computer -Force }
        Remove-PSSession $s -ErrorAction SilentlyContinue
        Start-Sleep 8; Wait-PSDirect $Name $cred
        $s = New-PSSession -VMName $Name -Credential $cred
        Restart-Agent $s
        $res = Send-Step $Name $cred @{ action = 'windows' } 'create-check' (Join-Path $envDir 'tmp')
        if (-not $res.ok) { throw "desktop check failed: $($res.message)" }
        Invoke-Command -Session $s { Get-ChildItem C:\sbx\work\steps, C:\sbx\inbox -File -ErrorAction SilentlyContinue | Remove-Item -Force }
        Remove-PSSession $s -ErrorAction SilentlyContinue
        Remove-Item (Join-Path $envDir 'tmp') -Recurse -Force -ErrorAction SilentlyContinue
        Start-Sleep 3
        Checkpoint-VM -VM $vm -SnapshotName 'ready'   # running state: logged in, agent alive
        Stop-VM -VM $vm -TurnOff -Force               # the checkpoint holds the state; free the RAM
        $tl.total = [int]$sw.Elapsed.TotalSeconds
    }
    catch {
        $err = "$_"
        Stop-VM -VM $vm -TurnOff -Force -ErrorAction SilentlyContinue; Remove-VM -VM $vm -Force -ErrorAction SilentlyContinue
        Remove-Item $envDir -Recurse -Force -ErrorAction SilentlyContinue
        throw "create failed and was rolled back: $err"
    }
    $rec = [pscustomobject]@{ name = $Name; vm = $Name; base = $Base; hostname = $hn; prereqs = @($Prereqs); app = $App; install = $Install; memoryGB = $MemoryGB; created = (Get-Date -Format o) }
    $cat.envs = @($cat.envs) + $rec; Save-Catalog $cat
    Out-Result ([ordered]@{ ok = $true; env = $rec; install = $log; seconds = $tl })
}

function Invoke-List {
    $cat = Get-Catalog; $me = Get-Caller
    $envs = foreach ($e in $cat.envs) {
        $vm = Get-VM -Name $e.vm -ErrorAction SilentlyContinue
        $lk = Lock-Env $e.name
        try { $s = Sync-Lease $e.name } finally { $lk.Dispose() }
        $st = $s.state
        $holder = if ($st) {
            $h = [ordered]@{ label = (Get-HolderLabel $st); legacy = (-not $st.lease); session = "$($st.session)".Substring(0, [Math]::Min(8, "$($st.session)".Length)); status = $st.status
                             since = $st.since; idleMinutes = (Get-IdleMinutes $st); thisSession = [bool]($me.session -and $st.session -eq $me.session) }
            if ($h.thisSession) { $h.lease = $st.lease }   # lets a session recover its own token (e.g. after a context summary)
            $h
        } else { $null }
        $i = 0
        $queue = @($s.queue | ForEach-Object { $i++; [ordered]@{ position = $i; label = $_.label; since = $_.since; thisSession = [bool]($me.session -and $_.session -eq $me.session) } })
        [ordered]@{ name = $e.name; base = $e.base; state = $(if ($vm) { "$($vm.State)" } else { 'MISSING' }); prereqs = $e.prereqs; app = $e.app; install = $e.install
                    inUseBy = $(if ($st) { Get-HolderLabel $st } else { $null }); holder = $holder; queue = $queue; notes = @($s.notes); created = $e.created }
    }
    Out-Result ([ordered]@{ bases = @($cat.bases | Select-Object name, vhd, user, source, os, created); envs = @($envs); freeRamGB = (Get-FreeRamGB); root = (Get-Config).root })
}

function Invoke-Start {
    Need-Name
    $e = Get-EnvRec $Name; $b = Get-BaseRec $e.base; $cred = New-Cred $b
    $me = Get-Caller; $myStamp = Get-ProcStamp $PID
    $ctx = @{ notes = New-Object Collections.ArrayList; mode = $null; lastSync = $null }; $ticket = $null; $acq = $null
    $waitSw = [Diagnostics.Stopwatch]::StartNew()
    $waitLimit = if ($TimeoutSec) { $TimeoutSec } else { 7200 }
    # A waiter whose caller (the tool's shell) is gone must not go on to grab the env for nobody.
    $parentId = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
    $parentStamp = Get-ProcStamp $parentId

    # Take the lease (under the env lock, so two starts can never both win). Rule: the env must have no live
    # holder, and nobody may be queued ahead of us (no barging past waiters).
    $tryTake = {
        $lk = Lock-Env $Name
        try {
            $s = Sync-Lease $Name; $ctx.lastSync = $s
            foreach ($note in $s.notes) { if (-not $ctx.notes.Contains($note)) { [void]$ctx.notes.Add($note) } }
            $st = $s.state
            $stamp = [ordered]@{ status = 'starting'; starterPid = $PID; starterStamp = $myStamp }
            $new = {
                [pscustomobject][ordered]@{ lease = [guid]::NewGuid().ToString('N').Substring(0, 12); status = 'starting'
                    session = $me.session; label = $me.label; holderPid = $me.holderPid; holderStamp = $me.holderStamp
                    starterPid = $PID; starterStamp = $myStamp; since = (Get-Date -Format o); lastUsed = (Get-Date -Format o); runDir = $null; stepSeq = 0 }
            }
            if ($st -and $Lease -and $st.lease -eq $Lease) {
                if ($st.status -eq 'starting') { throw "environment '$Name' is already being started under this lease" }
                foreach ($k in $stamp.Keys) { $st.$k = $stamp[$k] }; $st.lastUsed = (Get-Date -Format o)
                Set-State $Name $st; $ctx.mode = 'revert (same lease)'; return $st
            }
            if ($st -and $Force) { $nl = & $new; Set-State $Name $nl; $ctx.mode = "taken over from '$(Get-HolderLabel $st)'"; return $nl }
            if ($st) { return $null }
            $q = @($s.queue)
            if ($q.Count -and -not $Force -and -not ($ticket -and $q[0].ticket -eq $ticket)) { return $null }
            if ($ticket) { Save-Queue $Name @($q | Where-Object { $_.ticket -ne $ticket }) }
            $nl = & $new; Set-State $Name $nl; $ctx.mode = $(if ($ticket) { 'from queue' } else { 'free' }); return $nl
        } finally { $lk.Dispose() }
    }
    $leaveQueue = {
        if (-not $ticket) { return }
        $lk = Lock-Env $Name
        try { Save-Queue $Name @(Get-Queue $Name | Where-Object { $_.ticket -ne $ticket }) } finally { $lk.Dispose() }
    }

    $acq = & $tryTake
    if (-not $acq) {
        if (-not $Wait) { throw (Format-Busy $ctx.lastSync $me) }
        $ticket = [guid]::NewGuid().ToString('N').Substring(0, 8)
        $lk = Lock-Env $Name
        try {
            $q = @(Get-Queue $Name) + [pscustomobject][ordered]@{ ticket = $ticket; session = $me.session; label = $me.label
                                                                 waiterPid = $PID; waiterStamp = $myStamp; since = (Get-Date -Format o) }
            Save-Queue $Name $q
        } finally { $lk.Dispose() }
        try {
            while (-not ($acq = & $tryTake)) {
                if ($waitSw.Elapsed.TotalSeconds -gt $waitLimit) { throw "gave up waiting for '$Name' after $waitLimit s. $(Format-Busy $ctx.lastSync $me)" }
                if ($parentStamp -and -not (Test-ProcAlive $parentId $parentStamp)) { throw "the caller of this wait has gone away; left the queue for '$Name'" }
                Start-Sleep -Seconds 3
            }
        } finally { if (-not $acq) { & $leaveQueue } }
    }
    $waited = [math]::Round($waitSw.Elapsed.TotalSeconds, 1)

    # The lease is ours ('starting'); now the slow part, outside the lock. Any failure gives the lease back.
    try {
      if ($FakeVm) {
        $runDir = Join-Path (Join-Path $RunsDir $Name) (Get-Date -Format 'yyyyMMdd-HHmmss-fff'); New-Item $runDir -ItemType Directory -Force | Out-Null
        Start-Sleep -Seconds ([int]("0" + $env:HV_TEST_FAKE_START_SEC)); $tl = [ordered]@{ fake = $true }
        if ($env:HV_TEST_FAKE_START_FAIL -eq '1') { throw 'fake start failure' }
      } else {
        $vm = Get-VM -Name $e.vm
        if ($vm.State -ne 'Running') {
            $need = [math]::Ceiling($vm.MemoryStartup / 1GB); $free = Get-FreeRamGB
            if ($free -lt $need + 0.5) { throw "only $free GB RAM free; '$Name' needs $need GB. Stop another environment or VM first (ask the user)." }
        }
        $sw = [Diagnostics.Stopwatch]::StartNew(); $tl = [ordered]@{}
        Restore-VMSnapshot -VMName $e.vm -Name 'ready' -Confirm:$false
        if ((Get-VM -Name $e.vm).State -ne 'Running') { Start-VM -Name $e.vm }
        $tl.restored = [math]::Round($sw.Elapsed.TotalSeconds, 1)
        Wait-PSDirect $e.vm $cred 120
        $s = New-PSSession -VMName $e.vm -Credential $cred
        try { Sync-Tools $s; Restart-Agent $s } finally { Remove-PSSession $s -ErrorAction SilentlyContinue }
        $runDir = Join-Path (Join-Path $RunsDir $Name) (Get-Date -Format 'yyyyMMdd-HHmmss')
        New-Item (Join-Path $runDir 'steps') -ItemType Directory -Force | Out-Null
        $res = Send-Step $e.vm $cred @{ action = 'windows' } '000-check' (Join-Path $runDir 'steps')   # proves the desktop answers
        if (-not $res.ok) { throw "desktop check failed after restore: $($res.message)" }
        $tl.ready = [math]::Round($sw.Elapsed.TotalSeconds, 1)
      }
    }
    catch {
        $err = "$_"
        $lk = Lock-Env $Name
        try { $cur = Get-State $Name; if ($cur -and $cur.lease -eq $acq.lease) { Remove-State $Name } } finally { $lk.Dispose() }
        throw "start failed, lease released: $err"
    }
    $lk = Lock-Env $Name
    try {
        $cur = Get-State $Name
        if (-not $cur -or $cur.lease -ne $acq.lease) { throw "environment '$Name' was taken over (-Force) while it was starting; it is not yours" }
        $cur.status = 'ready'; $cur.starterPid = $null; $cur.starterStamp = $null; $cur.runDir = $runDir; $cur.stepSeq = 0
        $cur.lastUsed = (Get-Date -Format o)
        Set-State $Name $cur
        $behind = @(Get-Queue $Name).Count
    } finally { $lk.Dispose() }
    $res = [ordered]@{ ok = $true; env = $Name; lease = $acq.lease; how = $ctx.mode; waitedSeconds = $waited; queuedBehindYou = $behind
                       runDir = $runDir; seconds = $tl; freeRamGB = (Get-FreeRamGB); notes = @($ctx.notes)
                       next = "pass -Lease $($acq.lease) to every command for '$Name', and 'stop -Name $Name -Lease $($acq.lease)' when done" }
    if (-not $me.holderPid) {
        $res.warning = "could not tell which agent session runs this tool, so the lease will NOT be released when that session exits. Run 'stop -Name $Name -Lease $($acq.lease)' yourself when done, also on failure."
    }
    Out-Result $res
}

function Invoke-StepCmd {
    if (-not $Action) { throw 'step needs an action: windows|tree|shot|launch|wait|focus|invoke|click|rclick|dclick|move|drag|type|keys|read|close' }
    $r = Use-Lease -Bump; $cred = New-Cred $r.base
    $st = $r.state
    $stepId = '{0:d3}-{1}' -f $st.stepSeq, $Action
    $outDir = Join-Path $st.runDir 'steps'
    if ($FakeVm) { Out-Result ([ordered]@{ ok = $true; fake = $true; stepId = $stepId }); return }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    if ($Action -eq 'launch' -and $Medium) {
        # Start at medium integrity (like a normal user) through a Limited interactive task; the elevated agent
        # can still drive it. Then wait for its window with a normal step.
        if (-not $Target) { throw 'launch -Medium needs -Target <guest exe path>' }
        Invoke-Command -VMName $r.env.vm -Credential $cred -ArgumentList $Target, $Value, $r.base.user {
            param($exe, $argText, $user)
            $a = if ($argText) { New-ScheduledTaskAction -Execute $exe -Argument $argText -WorkingDirectory (Split-Path $exe) } else { New-ScheduledTaskAction -Execute $exe -WorkingDirectory (Split-Path $exe) }
            $p = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$user" -LogonType Interactive -RunLevel Limited
            Register-ScheduledTask -TaskName 'sbx-launch-medium' -Action $a -Principal $p -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances Parallel) -Force | Out-Null
            Start-ScheduledTask -TaskName 'sbx-launch-medium'
        } | Out-Null
        $req = [ordered]@{ action = 'wait'; window = $(if ($Window) { $Window } else { [IO.Path]::GetFileNameWithoutExtension($Target) }); timeout = $(if ($TimeoutSec) { $TimeoutSec } else { 30 }) }
        if ($SettleMs) { $req.settleMs = $SettleMs }
        $res = Send-Step $r.env.vm $cred $req $stepId $outDir
        if (-not $NoShot) { $shot = Send-Step $r.env.vm $cred ([ordered]@{ action = 'shot'; window = $req.window; crop = [bool]$Crop }) "$stepId-shot" $outDir; $res.screenshot = $shot.screenshot }
        $res | Add-Member -NotePropertyName integrity -NotePropertyValue 'medium' -Force
    }
    else {
        $req = [ordered]@{ action = $Action }
        if ($Target) { $req.target = $Target }; if ($ValueGiven) { $req.value = $Value }; if ($Window) { $req.window = $Window }
        if ($X -ge 0) { $req.x = $X }; if ($Y -ge 0) { $req.y = $Y }; if ($ToX -ge 0) { $req.toX = $ToX }; if ($ToY -ge 0) { $req.toY = $ToY }
        if ($Depth) { $req.depth = $Depth }; if ($Crop) { $req.crop = $true }; if ($NoShot) { $req.noShot = $true }
        if ($SettleMs) { $req.settleMs = $SettleMs }; if ($TimeoutSec) { $req.timeout = $TimeoutSec }
        $res = Send-Step $r.env.vm $cred $req $stepId $outDir
    }
    $res | Add-Member -NotePropertyName ms -NotePropertyValue $sw.ElapsedMilliseconds -Force
    Out-Result $res
}

function Invoke-Run {
    if (-not $Scenario -or -not (Test-Path $Scenario)) { throw "-Scenario <file> is required and must exist" }
    $r = Use-Lease; $cred = New-Cred $r.base
    $timeout = if ($TimeoutSec) { $TimeoutSec } else { 600 }
    $id = New-RunId 'run'
    $leaf = Split-Path $Scenario -Leaf
    $text = [IO.File]::ReadAllText((Resolve-Path $Scenario).Path)
    $keep = if ($KeepOpen) { ' -KeepOpen' } else { '' }
    $runner = "& C:\sbx\tools\run-scenario.ps1 -Scenario 'C:\sbx\work\scenarios\$leaf' -OutDir 'C:\sbx\work\results\$id'$keep"
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $s = New-PSSession -VMName $r.env.vm -Credential $cred
    try {
        Invoke-Command -Session $s -ArgumentList $leaf, $text, $id, $runner {
            param($leaf, $text, $id, $runner)
            $bom = New-Object Text.UTF8Encoding($true)   # guest PS 5.1 reads BOM-less files as CP949
            New-Item C:\sbx\work\scenarios, C:\sbx\work\results -ItemType Directory -Force | Out-Null
            [IO.File]::WriteAllText("C:\sbx\work\scenarios\$leaf", $text, $bom)
            [IO.File]::WriteAllText("C:\sbx\work\_exec\$id.ps1", $runner, $bom)
        }
        Invoke-Command -Session $s -ScriptBlock $DesktopTask -ArgumentList $id, $r.base.user
        $done = Invoke-Command -Session $s -ArgumentList $id, $timeout {
            param($id, $timeout)
            $w = [Diagnostics.Stopwatch]::StartNew()
            while (-not (Test-Path "C:\sbx\work\results\$id\done") -and $w.Elapsed.TotalSeconds -lt $timeout) { Start-Sleep -Milliseconds 200 }
            $ok = Test-Path "C:\sbx\work\results\$id\done"
            if ($ok) { Unregister-ScheduledTask -TaskName "sbx-exec-$id" -Confirm:$false -ErrorAction SilentlyContinue }
            $ok
        }
        $out = Join-Path (Join-Path $r.state.runDir 'results') $id
        New-Item $out -ItemType Directory -Force | Out-Null
        Copy-Item "C:\sbx\work\results\$id\*" -Destination $out -FromSession $s -Recurse -Force -ErrorAction SilentlyContinue
    }
    finally { Remove-PSSession $s -ErrorAction SilentlyContinue }
    $rep = if (Test-Path (Join-Path $out 'report.json')) { Read-Json (Join-Path $out 'report.json') } else { $null }
    $shots = @(Get-ChildItem $out -Filter *.png -ErrorAction SilentlyContinue | ForEach-Object FullName)
    Out-Result ([ordered]@{ ok = [bool]($done -and $rep -and -not $rep.error -and $rep.summary.failed -eq 0); finished = [bool]$done; seconds = [math]::Round($sw.Elapsed.TotalSeconds, 1)
                            summary = $rep.summary; error = $rep.error; failed = @($rep.tests | Where-Object { -not $_.pass }); notes = $rep.notes; screenshots = $shots; outDir = $out })
}

function Invoke-ExecCmd {
    $text = if ($File) { [IO.File]::ReadAllText((Resolve-Path $File).Path) } elseif ($Code) { $Code } else { throw 'exec needs -Code or -File' }
    $r = Use-Lease; $cred = New-Cred $r.base
    $timeout = if ($TimeoutSec) { $TimeoutSec } else { 600 }
    if (-not $Desktop) {
        # Elevated admin, non-interactive logon: fine for installs, files, registry, services. Not for UI.
        $sb = [ScriptBlock]::Create($text)
        $out = Invoke-Command -VMName $r.env.vm -Credential $cred -ScriptBlock $sb *>&1 | Out-String -Width 300
        Out-Result ([ordered]@{ ok = $true; mode = 'direct'; output = $out })
        return
    }
    $id = New-RunId 'exec'
    $s = New-PSSession -VMName $r.env.vm -Credential $cred
    try {
        Invoke-Command -Session $s -ArgumentList $id, $text {
            param($id, $text)
            [IO.File]::WriteAllText("C:\sbx\work\_exec\$id.ps1", $text, (New-Object Text.UTF8Encoding($true)))
        }
        Invoke-Command -Session $s -ScriptBlock $DesktopTask -ArgumentList $id, $r.base.user
        $res = Invoke-Command -Session $s -ArgumentList $id, $timeout {
            param($id, $timeout)
            $w = [Diagnostics.Stopwatch]::StartNew()
            while (-not (Test-Path "C:\sbx\work\_exec\$id.json") -and $w.Elapsed.TotalSeconds -lt $timeout) { Start-Sleep -Milliseconds 200 }
            $j = Get-Content "C:\sbx\work\_exec\$id.json" -Raw -ErrorAction SilentlyContinue
            if ($j) { Unregister-ScheduledTask -TaskName "sbx-exec-$id" -Confirm:$false -ErrorAction SilentlyContinue }
            $j
        }
    } finally { Remove-PSSession $s -ErrorAction SilentlyContinue }
    if (-not $res) { throw "desktop exec did not finish within ${timeout}s" }
    $o = $res | ConvertFrom-Json; $o | Add-Member -NotePropertyName mode -NotePropertyValue 'desktop' -Force
    $o | Add-Member -NotePropertyName ok -NotePropertyValue ([bool](-not $o.error -and -not $o.exitCode)) -Force
    Out-Result $o
}

function Invoke-Push {
    if (-not $Path -or -not (Test-Path $Path)) { throw '-Path <host file or folder> is required' }
    $r = Use-Lease; $cred = New-Cred $r.base
    $s = New-PSSession -VMName $r.env.vm -Credential $cred
    try {
        Invoke-Command -Session $s -ArgumentList $Dest { param($d) New-Item $d -ItemType Directory -Force | Out-Null }
        $it = Get-Item $Path
        $src = if ($it.PSIsContainer) { Join-Path $it.FullName '*' } else { $it.FullName }
        Copy-Item $src -Destination $Dest -ToSession $s -Recurse -Force
    } finally { Remove-PSSession $s -ErrorAction SilentlyContinue }
    Out-Result @{ ok = $true; copied = $Path; to = $Dest }
}

function Invoke-Pull {
    if (-not $Path) { throw '-Path <guest path> is required' }
    $r = Use-Lease; $cred = New-Cred $r.base
    $out = Join-Path $r.state.runDir 'pulled'; New-Item $out -ItemType Directory -Force | Out-Null
    $s = New-PSSession -VMName $r.env.vm -Credential $cred
    try { Copy-Item $Path -Destination $out -FromSession $s -Recurse -Force } finally { Remove-PSSession $s -ErrorAction SilentlyContinue }
    Out-Result @{ ok = $true; from = $Path; to = $out }
}

function Invoke-Screen {
    Need-Name
    $e = Get-EnvRec $Name
    $st = Get-State $Name
    $dir = if ($st -and $st.runDir) { $st.runDir } else { Join-Path $RunsDir $Name }
    New-Item $dir -ItemType Directory -Force | Out-Null
    $p = Join-Path $dir ('console-' + (Get-Date -Format 'HHmmss') + '.png')
    & (Join-Path $PSScriptRoot 'vm-thumb.ps1') -VMName $e.vm -OutFile $p -Width 1280 -Height 720 | Out-Null
    Out-Result @{ ok = $true; screenshot = $p; note = 'host-side console image, scaled to 1280x720 (guest screen is 1920x1080)' }
}

function Invoke-Stop {
    Need-Name
    $e = Get-EnvRec $Name; $me = Get-Caller
    $lk = Lock-Env $Name
    try {
        # The VM is turned off while the lock is held, so the next waiter can't start restoring it underneath us.
        $s = Sync-Lease $Name; $st = $s.state
        if ($st -and $st.lease -and $st.lease -ne $Lease -and -not $Force) {   # legacy records (no lease) stop without a token
            $why = if ($Lease) { "lease '$Lease' is no longer valid (it was taken over)." } else { '-Lease is required.' }
            throw "$why '$Name' is held by '$(Get-HolderLabel $st)' since $($st.since).$(Get-OwnHint $st $me) Only use -Force if the user says so."
        }
        $vm = Get-VM -Name $e.vm -ErrorAction SilentlyContinue
        if ($vm -and $vm.State -ne 'Off') { Stop-VM -VM $vm -TurnOff -Force -ErrorAction SilentlyContinue }
        Remove-State $Name
        $next = @($s.queue | Select-Object -First 1 | ForEach-Object { $_.label })
    } finally { $lk.Dispose() }
    Out-Result ([ordered]@{ ok = $true; env = $Name; note = 'turned off and released; the next start reverts to the ready checkpoint'
                            nextInQueue = $(if ($next) { $next[0] } else { $null }); waiting = @($s.queue).Count })
}

function Invoke-Remove {
    Need-Name
    $cfg = Get-Config; $cat = Get-Catalog
    $e = $cat.envs | Where-Object { $_.name -eq $Name }
    if (-not $e) { throw "unknown environment '$Name'" }
    $lk = Lock-Env $Name
    try {
        $s = Sync-Lease $Name
        if (($s.state -or @($s.queue).Count) -and -not $Force) {
            $who = if ($s.state) { "held by '$(Get-HolderLabel $s.state)' since $($s.state.since)" } else { 'not held' }
            throw "environment '$Name' is in use ($who, $(@($s.queue).Count) waiting). Ask the user; -Force removes it anyway."
        }
        $vm = Get-VM -Name $e.vm -ErrorAction SilentlyContinue
        if ($vm) {
            if ($vm.Notes -notlike "$Tag*") { throw "VM '$($e.vm)' is not tagged as a $Tag; refusing to delete it" }
            if ($vm.State -ne 'Off') { Stop-VM -VM $vm -TurnOff -Force -ErrorAction SilentlyContinue }
            Remove-VM -VM $vm -Force
        }
        Remove-Item (Join-Path (Join-Path $cfg.root 'envs') $Name) -Recurse -Force -ErrorAction SilentlyContinue
        Remove-State $Name; Save-Queue $Name @()
        $cat.envs = @($cat.envs | Where-Object { $_.name -ne $Name }); Save-Catalog $cat
    } finally { $lk.Dispose() }
    Remove-Item (Join-Path $LockDir "$Name.lock") -ErrorAction SilentlyContinue
    Out-Result @{ ok = $true; removed = $Name }
}

function Invoke-RemoveBase {
    Need-Name 'base image'
    $cat = Get-Catalog; $b = Get-BaseRec $Name
    $kids = @($cat.envs | Where-Object { $_.base -eq $Name })
    if ($kids) { throw "base '$Name' still has environments: $($kids.name -join ', '). Remove them first." }
    if (Test-Path $b.vhd) { Set-ItemProperty $b.vhd -Name IsReadOnly -Value $false; Remove-Item $b.vhd -Force }
    $cat.bases = @($cat.bases | Where-Object { $_.name -ne $Name }); Save-Catalog $cat
    Out-Result @{ ok = $true; removed = $Name }
}

try {
    switch ($Command.ToLower()) {
        'config' { Invoke-Config }
        'base' { Invoke-Base }
        'create' { Invoke-Create }
        { $_ -in 'list', 'status' } { Invoke-List }
        'start' { Invoke-Start }
        'step' { Invoke-StepCmd }
        'run' { Invoke-Run }
        'exec' { Invoke-ExecCmd }
        'push' { Invoke-Push }
        'pull' { Invoke-Pull }
        'screen' { Invoke-Screen }
        'stop' { Invoke-Stop }
        'remove' { Invoke-Remove }
        'remove-base' { Invoke-RemoveBase }
        default { throw "unknown command '$Command'" }
    }
}
catch {
    Out-Result ([ordered]@{ ok = $false; error = "$_" })
    exit 1
}
