# Runs inside the sandbox. Executes C:\sbx\work\_exec\<Id>.ps1 and captures all output to <Id>.json,
# because 'wsb exec' itself cannot return a process's stdout.
param([Parameter(Mandatory)][string]$Id)
$dir = 'C:\sbx\work\_exec'
$script = Join-Path $dir "$Id.ps1"
$result = [ordered]@{ id = $Id; user = "$env:USERDOMAIN\$env:USERNAME"; exitCode = $null; output = ''; error = $null; seconds = 0 }
$sw = [Diagnostics.Stopwatch]::StartNew()
$buf = New-Object System.Collections.ArrayList   # streamed, so output before an exception is kept
try {
    $global:LASTEXITCODE = 0
    & $script *>&1 | ForEach-Object { [void]$buf.Add($_) }
    $result.exitCode = $global:LASTEXITCODE
}
catch {
    $result.error = "$_`n$($_.ScriptStackTrace)"
    $result.exitCode = 1
}
$result.output = ($buf | Out-String -Width 400)
$result.seconds = [math]::Round($sw.Elapsed.TotalSeconds, 1)
$result | ConvertTo-Json -Depth 4 | Out-File (Join-Path $dir "$Id.json") -Encoding utf8
