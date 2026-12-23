<#
  tab-schedule: schedules for THIS AI Explorer tab.

  The AI Explorer app gives each Claude/Codex tab three environment variables:
  AIE_TAB_ID, AIE_TAB_NONCE and AIE_REQUEST_DIR. This script drops a request
  file into AIE_REQUEST_DIR (written as .tmp, then renamed to .req.json), waits
  for the app's .reply.json and prints that reply (JSON, non-ASCII as \uXXXX).

  Usage:
    tab-schedule.ps1 add -Name <name> -Daily HH:MM [-Days mon,wed,fri] -PromptFile <path>
    tab-schedule.ps1 add -Name <name> -At "YYYY-MM-DD HH:MM" -PromptFile <path>
    tab-schedule.ps1 list
    tab-schedule.ps1 runs [-Limit 20]
    tab-schedule.ps1 enable|disable|run-now|remove -Id <id>

  Exit codes: 0 ok, 1 refused (see message), 2 no answer from the app
  (timeout: the result is unknown), 3 not inside an AI Explorer tab.

  Keep this file ASCII: Windows PowerShell 5.1 reads a file without a BOM in
  the system code page.
#>
param(
  [Parameter(Position = 0)][string]$Op = '',
  [string]$Name,
  [string]$Daily,
  [string]$Days,
  [string]$At,
  [string]$PromptFile,
  [string]$Id,
  [int]$Limit = 0,
  [int]$TimeoutSec = 20
)

$ErrorActionPreference = 'Stop'

function Out-Result([hashtable]$obj, [int]$code) {
  # ASCII JSON, like the app's replies.
  $json = ConvertTo-Json -InputObject $obj -Compress -Depth 5
  $sb = New-Object System.Text.StringBuilder
  foreach ($ch in $json.ToCharArray()) {
    if ([int]$ch -gt 126) { [void]$sb.AppendFormat('\u{0:x4}', [int]$ch) } else { [void]$sb.Append($ch) }
  }
  Write-Output $sb.ToString()
  exit $code
}

function Fail([string]$err, [string]$msg, [int]$code = 1) {
  Out-Result @{ ok = $false; error = $err; message = $msg } $code
}

$ops = @('add', 'list', 'runs', 'enable', 'disable', 'run-now', 'remove')
if ($ops -notcontains $Op) {
  Fail 'bad-request' ("Unknown command '" + $Op + "'. Use one of: " + ($ops -join ', ') + '.')
}

$tabId = $env:AIE_TAB_ID
$nonce = $env:AIE_TAB_NONCE
$dir = $env:AIE_REQUEST_DIR
if (-not $tabId -or -not $nonce -or -not $dir) {
  Fail 'no-tab' 'This only works inside a Claude or Codex tab of the AI Explorer app. If the app was just updated, reopen this tab (close it and click it again) and retry.' 3
}

$req = [ordered]@{
  v = 1
  ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  tabId = $tabId
  nonce = $nonce
  op = $Op
}

if ($Op -eq 'add') {
  if (-not $Name) { Fail 'bad-request' 'add needs -Name.' }
  if (-not $PromptFile) { Fail 'bad-request' 'add needs -PromptFile (a UTF-8 text file with the prompt).' }
  if ([bool]$Daily -eq [bool]$At) { Fail 'bad-request' 'add needs exactly one of -Daily HH:MM or -At "YYYY-MM-DD HH:MM".' }
  if (-not (Test-Path -LiteralPath $PromptFile -PathType Leaf)) { Fail 'bad-request' ("Prompt file not found: " + $PromptFile) }
  try {
    $strict = New-Object System.Text.UTF8Encoding($false, $true)
    $prompt = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $PromptFile).ProviderPath, $strict)
  } catch {
    Fail 'bad-request' 'The prompt file is not UTF-8 text. Save it as UTF-8 (no BOM) and retry.'
  }
  $req.name = $Name
  $req.prompt = $prompt
  if ($Daily) {
    $req.daily = $Daily
    if ($Days) { $req.days = @($Days -split '[,\s]+' | Where-Object { $_ }) }
  } else {
    $req.at = $At
  }
} elseif ($Op -eq 'runs') {
  if ($Limit -gt 0) { $req.limit = $Limit }
} elseif ($Op -ne 'list') {
  if (-not $Id) { Fail 'bad-request' ($Op + ' needs -Id (from list).') }
  $req.id = $Id
}

$stem = 'r' + [guid]::NewGuid().ToString('N')
$tmp = Join-Path $dir ($stem + '.tmp')
$reqPath = Join-Path $dir ($stem + '.req.json')
$replyPath = Join-Path $dir ($stem + '.reply.json')

try {
  $body = ConvertTo-Json -InputObject $req -Compress -Depth 5
  [System.IO.File]::WriteAllText($tmp, $body, (New-Object System.Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmp -Destination $reqPath
} catch {
  Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue
  Fail 'no-app' ('Could not write the request into the app folder (' + $_.Exception.Message + '). Codex: run this command outside the sandbox.') 2
}

$deadline = (Get-Date).AddSeconds($TimeoutSec)
while ((Get-Date) -lt $deadline) {
  if (Test-Path -LiteralPath $replyPath) {
    $text = $null
    for ($i = 0; $i -lt 10 -and $null -eq $text; $i++) {
      try { $text = [System.IO.File]::ReadAllText($replyPath) } catch { Start-Sleep -Milliseconds 100 }
    }
    Remove-Item -LiteralPath $replyPath -ErrorAction SilentlyContinue
    if ($null -eq $text) { Fail 'timeout' 'The reply could not be read. Run list to see what happened.' 2 }
    Write-Output $text
    $ok = $false
    try { $ok = [bool](ConvertFrom-Json -InputObject $text).ok } catch { }
    if ($ok) { exit 0 } else { exit 1 }
  }
  Start-Sleep -Milliseconds 150
}

# No answer: take the request back so it cannot run later.
Remove-Item -LiteralPath $reqPath -ErrorAction SilentlyContinue
Fail 'timeout' 'The AI Explorer app did not answer. The result is unknown: run list before trying add again.' 2
