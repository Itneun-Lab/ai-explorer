# Resident step agent. Runs hidden in the user's desktop session for the whole sandbox session, so each
# interactive step skips PowerShell startup + module load (~3s -> ~1s per step).
# Host -> guest: the host drops C:\sbx\inbox\<id>.b64 (base64 request JSON) via a quick 'wsb exec'.
#   (Not via the mapped folder: the guest caches mapped-folder listings, so new host files show up ~20s late.)
# Guest -> host: results go to C:\sbx\work\steps\<id>.json (mapped; the host sees these immediately).
# Heartbeat: _exec\agent.heartbeat is touched every loop; a stale heartbeat makes the host fall back to exec.
$env:SBX_OUT = 'C:\sbx\work\steps'
Import-Module C:\sbx\tools\UiDriver.psm1 -DisableNameChecking -Force
$ErrorActionPreference = 'Stop'
. C:\sbx\tools\step-core.ps1

$inbox = 'C:\sbx\inbox'
$steps = 'C:\sbx\work\steps'
$hb = 'C:\sbx\work\_exec\agent.heartbeat'
$logFile = 'C:\sbx\work\_exec\agent.log'
New-Item $inbox -ItemType Directory -Force | Out-Null
"pid=$PID started=$(Get-Date -Format o)" | Out-File $logFile -Encoding utf8
$done = @{}

while ($true) {
    [IO.File]::WriteAllText($hb, (Get-Date -Format o))
    foreach ($f in @(Get-ChildItem $inbox -Filter '*.b64' -ErrorAction SilentlyContinue | Sort-Object Name)) {
        $id = $f.BaseName
        if ($done.ContainsKey($id)) { continue }
        $done[$id] = $true
        $sw = [Diagnostics.Stopwatch]::StartNew()
        try {
            $b64 = ([IO.File]::ReadAllText($f.FullName)).Trim()
            $reqPath = Join-Path $inbox "$id.req.json"
            [IO.File]::WriteAllText($reqPath, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64)))
            Invoke-SbxStep $id $reqPath
        }
        catch {
            @{ step = $id; ok = $false; message = "agent error: $_" } | ConvertTo-Json | Out-File (Join-Path $steps "$id.json") -Encoding utf8
        }
        "$(Get-Date -Format o) $id $($sw.ElapsedMilliseconds)ms" | Out-File $logFile -Append -Encoding utf8
        Remove-Item $f.FullName -ErrorAction SilentlyContinue
    }
    Start-Sleep -Milliseconds 50
}
