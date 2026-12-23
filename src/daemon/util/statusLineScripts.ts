/**
 * PowerShell status-line scripts for the status-line preset (see
 * statusLinePreset.ts), as the user wrote them on their main PC
 * (2026-11-18). Both read the CLI's status JSON from stdin as UTF-8 so
 * Korean folder names survive Windows PowerShell 5.1 as well as pwsh 7.
 */

/** claude: folder · model · ctx% · 5h% · 7d% (green/yellow/red by usage). */
export const CLAUDE_STATUSLINE_PS1 = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '[Console]::InputEncoding = [Text.Encoding]::UTF8',
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  '$raw = [Console]::In.ReadToEnd()',
  '$j = $raw | ConvertFrom-Json',
  '$esc = [char]27',
  'function C($code, $text) { "$esc[${code}m$text$esc[0m" }',
  "function PctColor($p) { if ($p -ge 90) { '31' } elseif ($p -ge 70) { '33' } else { '32' } }",
  '',
  '$parts = @()',
  '$dir = $j.workspace.current_dir',
  'if (-not $dir) { $dir = $j.cwd }',
  "if ($dir) { $parts += (C '36' (Split-Path -Leaf $dir)) }",
  "if ($j.model.display_name) { $parts += (C '35' $j.model.display_name) }",
  '',
  '$ctx = $j.context_window.used_percentage',
  'if ($null -ne $ctx) {',
  '  $parts += (C (PctColor $ctx) ("ctx {0:N0}%" -f $ctx))',
  '}',
  '$five = $j.rate_limits.five_hour.used_percentage',
  'if ($null -ne $five) { $parts += (C (PctColor $five) ("5h {0:N0}%" -f $five)) }',
  '$week = $j.rate_limits.seven_day.used_percentage',
  'if ($null -ne $week) { $parts += (C (PctColor $week) ("7d {0:N0}%" -f $week)) }',
  '',
  "[Console]::Out.Write(($parts -join ' | '))",
  '',
].join('\r\n');

/** agy: folder · ctx% · Gemini 5h/7d · Argon 7d (used = 1 - remaining). */
export const AGY_STATUSLINE_PS1 = [
  '# Antigravity CLI custom status line',
  '# stdin: session status JSON from agy (includes cwd, context_window, quota).',
  '$utf8 = [System.Text.UTF8Encoding]::new($false)',
  '[Console]::OutputEncoding = $utf8',
  '$raw = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8).ReadToEnd()',
  'try { $d = $raw | ConvertFrom-Json } catch { exit 0 }',
  '',
  '$esc = [char]27',
  'function C($code, $text) { "$esc[${code}m$text$esc[0m" }',
  'function Pct($label, $n) {',
  '    $n = [math]::Round([double]$n)',
  '    $col = if ($n -ge 90) { 31 } elseif ($n -ge 70) { 33 } else { 32 }',
  '    C $col "$label $n%"',
  '}',
  'function Used($label, $bucket) {',
  '    if ($null -eq $bucket -or $null -eq $bucket.remaining_fraction) { return $null }',
  '    Pct $label ((1 - [double]$bucket.remaining_fraction) * 100)',
  '}',
  '',
  '$parts = @()',
  '$cwd = $d.workspace.current_dir; if (-not $cwd) { $cwd = $d.cwd }',
  'if ($cwd) { $parts += C 36 (Split-Path $cwd -Leaf) }',
  "if ($null -ne $d.context_window.used_percentage) { $parts += Pct 'ctx' $d.context_window.used_percentage }",
  '',
  '$q = $d.quota',
  'if ($q) {',
  "    $gem = @((Used '5h' $q.'gemini-5h'), (Used '7d' $q.'gemini-weekly')) | Where-Object { $_ }",
  "    if ($gem) { $parts += (C 35 'Gemini') + ' ' + ($gem -join ' ') }",
  "    $argon = Used '7d' $q.'gemini-argon-wtu-weekly'",
  "    if ($argon) { $parts += (C 35 'Argon') + ' ' + $argon }",
  '}',
  '',
  "Write-Output ($parts -join ' | ')",
  '',
].join('\r\n');

/** codex has built-in status-line items; no script. */
export const CODEX_STATUS_LINE = [
  'model-with-reasoning', 'context-used', 'weekly-limit',
  'task-progress', 'run-state', 'five-hour-limit',
];
