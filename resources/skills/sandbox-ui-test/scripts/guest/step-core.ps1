# Dot-sourced by step.ps1 (one-shot) and agent.ps1 (resident). Requires UiDriver to be imported.
# Performs ONE interactive action described by C:\sbx\work\steps\<StepId>.req.json and writes <StepId>.json.

function Invoke-SbxStep([string]$StepId, [string]$ReqPath) {
    $dir = 'C:\sbx\work\steps'
    if (-not $ReqPath) { $ReqPath = Join-Path $dir "$StepId.req.json" }
    $req = Get-Content $ReqPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $res = [ordered]@{ step = $StepId; action = $req.action; ok = $true; message = $null; data = $null; screenshot = $null }
    $changesState = $req.action -in 'launch', 'invoke', 'click', 'rclick', 'dclick', 'move', 'drag', 'type', 'keys', 'close', 'focus'
    $win = $null
    try {
        $timeout = if ($req.timeout) { [int]$req.timeout } else { 10 }
        if ($req.window -and $req.action -ne 'launch') { $win = Wait-Window -Title $req.window -TimeoutSec $timeout }
        elseif ($req.action -notin 'launch', 'shot', 'windows', 'keys', 'move', 'drag') { $win = Get-Window }

        switch ($req.action) {
            'windows' { $res.data = @(Get-TopWindows | Select-Object Name, ProcessId, ClassName, Rect) }
            'tree' { $res.data = Get-ElementTree -Root $win -MaxDepth ([int]$(if ($req.depth) { $req.depth } else { 8 })) }
            'shot' { }
            'launch' {
                $w = Start-App -Path $req.target -Arguments $req.value -WindowTitle $req.window -TimeoutSec 30
                if ($w -is [System.Windows.Automation.AutomationElement]) { $win = $w; $res.message = "window: $($w.Current.Name)" } else { $res.message = 'started (no window found yet)' }
            }
            'wait' { $res.message = "window found: $($win.Current.Name)" }
            'focus' { Set-Foreground $win; $res.message = "focused: $($win.Current.Name)" }
            'invoke' { $el = Resolve-Target $req.target -Root $win; $res.message = Invoke-Element $el }
            { $_ -in 'click', 'rclick', 'dclick' } {
                Set-Foreground $win
                $right = $req.action -eq 'rclick'; $dbl = $req.action -eq 'dclick'
                if ($req.target) { $el = Resolve-Target $req.target -Root $win; Click-Element $el -Right:$right -Double:$dbl; $res.message = "clicked $($req.target)" }
                else { Click-Point -X ([int]$req.x) -Y ([int]$req.y) -Right:$right -Double:$dbl; $res.message = "clicked at $($req.x),$($req.y)" }
            }
            'move' {
                # Hover only. Raw coordinates, or the centre of -Target. No Set-Foreground: hover must not change focus.
                if ($req.target) { $x, $y = Get-Center (Resolve-Target $req.target -Root $win) } else { $x = [int]$req.x; $y = [int]$req.y }
                Move-Pointer -X $x -Y $y; $res.message = "pointer at $x,$y"
            }
            'drag' {
                if ($null -eq $req.x -or $null -eq $req.toX) { throw 'drag needs -X -Y -ToX -ToY' }
                if ($win) { Set-Foreground $win }
                Drag-Point -X ([int]$req.x) -Y ([int]$req.y) -ToX ([int]$req.toX) -ToY ([int]$req.toY); $res.message = "dragged $($req.x),$($req.y) -> $($req.toX),$($req.toY)"
            }
            'type' {
                if ($null -eq $req.value) { throw 'type needs -Value' }
                if ($req.target) { $el = Resolve-Target $req.target -Root $win; $res.message = Set-ElementText $el ([string]$req.value) }
                else { Set-Foreground $win; Send-Keys ([string]$req.value) -Literal; $res.message = 'typed into focused element' }
            }
            'keys' { if ($null -eq $req.value) { throw 'keys needs -Value' }; if ($win) { Set-Foreground $win }; Send-Keys ([string]$req.value); $res.message = "sent $($req.value)" }
            'read' { $el = Resolve-Target $req.target -Root $win; $res.data = Get-ElementText $el }
            'close' {
                $wp = $null
                if ($win.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$wp)) { $wp.Close() } else { Stop-Process -Id $win.Current.ProcessId -Force }
                $res.message = "closed $($win.Current.Name)"
            }
            default { throw "unknown action '$($req.action)'" }
        }
        if ($changesState) { Start-Sleep -Milliseconds ([int]$(if ($req.settleMs) { $req.settleMs } else { 500 })) }
    }
    catch {
        $res.ok = $false
        $res.message = "$_"
    }

    if (($changesState -or $req.action -eq 'shot' -or -not $res.ok) -and -not $req.noShot) {
        try {
            $shotWin = if ($req.crop -and $win -and $req.action -ne 'close') { $win } else { $null }
            $res.screenshot = Split-Path (Save-Screenshot -Name $StepId -Window $shotWin) -Leaf
            $res.screenSize = "$([System.Windows.Forms.SystemInformation]::VirtualScreen.Size)"
        } catch { $res.message = "$($res.message) | screenshot failed: $_" }
    }
    # 'posted' = the host PC is locked: input went out as window messages and the picture was composed with
    # PrintWindow. Real-cursor behaviour (OLE drag & drop, system hover) is not exercised in that mode.
    $res.inputMode = Get-InputMode
    $json = $res | ConvertTo-Json -Depth 6
    $tmp = Join-Path $dir "$StepId.json.tmp"
    [IO.File]::WriteAllText($tmp, $json, (New-Object Text.UTF8Encoding($false)))
    Move-Item $tmp (Join-Path $dir "$StepId.json") -Force   # atomic for the host poller
}
