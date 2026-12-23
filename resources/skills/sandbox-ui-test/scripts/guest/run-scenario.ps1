# Runs inside the sandbox in the user's desktop session. Executes a scenario script with UiDriver
# pre-imported, and always writes report.json (+ an error screenshot if the scenario throws).
param([Parameter(Mandatory)][string]$Scenario, [Parameter(Mandatory)][string]$OutDir, [switch]$KeepOpen)

New-Item $OutDir -ItemType Directory -Force | Out-Null
$env:SBX_OUT = $OutDir
Start-Transcript -Path (Join-Path $OutDir 'transcript.log') -Force | Out-Null
$err = $null
$sw = [Diagnostics.Stopwatch]::StartNew()
try {
    Import-Module C:\sbx\tools\UiDriver.psm1 -DisableNameChecking -Force
    $ErrorActionPreference = 'Stop'
    . $Scenario
}
catch {
    $err = "$_`n$($_.ScriptStackTrace)"
    Write-Host "SCENARIO ERROR: $err"
    try { Save-Screenshot 'error' | Out-Null } catch {}
}
finally {
    if (-not $KeepOpen) { try { Stop-LaunchedApps } catch {} }
    $report = [ordered]@{}
    try { (Get-SbxReport).GetEnumerator() | ForEach-Object { $report[$_.Key] = $_.Value } } catch {}
    $report.scenario = Split-Path $Scenario -Leaf
    $report.error = $err
    $report.seconds = [math]::Round($sw.Elapsed.TotalSeconds, 1)
    $tests = @($report.tests)
    $report.summary = [ordered]@{ total = $tests.Count; passed = @($tests | Where-Object { $_.pass }).Count; failed = @($tests | Where-Object { -not $_.pass }).Count }
    $report | ConvertTo-Json -Depth 6 | Out-File (Join-Path $OutDir 'report.json') -Encoding utf8
    Stop-Transcript | Out-Null
    New-Item (Join-Path $OutDir 'done') -ItemType File -Force | Out-Null
}
