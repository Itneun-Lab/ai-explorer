# UiDriver.psm1 — runs INSIDE Windows Sandbox (Windows PowerShell 5.1).
# UI Automation + real input + screenshots + a tiny assertion/report system.
# Import with: Import-Module C:\sbx\tools\UiDriver.psm1 -DisableNameChecking

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing, System.Windows.Forms
if (-not ('SbxNative' -as [type])) {
    Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class SbxNative {
    // Classic Win32 controls (Edit/Button/Static/ComboBox in Win32/MFC apps) show up in managed UIA as bare
    // Panes with no patterns in Windows Sandbox (client-side providers fail to register), so we talk to
    // their HWNDs directly. Timeouts keep a hung target app from hanging the test.
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeoutW(IntPtr h, uint m, IntPtr w, StringBuilder l, uint f, uint t, out IntPtr r);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeoutW(IntPtr h, uint m, IntPtr w, string l, uint f, uint t, out IntPtr r);
    [DllImport("user32.dll")] static extern IntPtr SendMessageTimeoutW(IntPtr h, uint m, IntPtr w, IntPtr l, uint f, uint t, out IntPtr r);
    [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
    public static string GetText(IntPtr h) {
        IntPtr len;
        SendMessageTimeoutW(h, 0x000E, IntPtr.Zero, IntPtr.Zero, 2, 5000, out len);          // WM_GETTEXTLENGTH
        var sb = new StringBuilder(len.ToInt32() + 1);
        IntPtr r;
        SendMessageTimeoutW(h, 0x000D, (IntPtr)sb.Capacity, sb, 2, 5000, out r);           // WM_GETTEXT
        return sb.ToString();
    }
    public static bool SetText(IntPtr h, string s) {
        IntPtr r;
        return SendMessageTimeoutW(h, 0x000C, IntPtr.Zero, s, 2, 5000, out r) != IntPtr.Zero; // WM_SETTEXT
    }
    public static bool ClickButton(IntPtr h) { return PostMessageW(h, 0x00F5, IntPtr.Zero, IntPtr.Zero); } // BM_CLICK (posted: never blocks on modal dialogs)
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    struct POINT { public int X; public int Y; }
    // Glide the real cursor in small steps so the app sees a real enter/move/leave sequence (hover menus,
    // edge strips, drag thresholds). A single SetCursorPos jump can skip mouseenter/mousemove entirely.
    public static void Glide(int x, int y, int steps) {
        POINT p; GetCursorPos(out p);
        if (steps < 1) steps = 1;
        for (int i = 1; i <= steps; i++) { SetCursorPos(p.X + (x - p.X) * i / steps, p.Y + (y - p.Y) * i / steps); System.Threading.Thread.Sleep(20); }
    }
    public static void Drag(int x1, int y1, int x2, int y2, int steps) {
        Glide(x1, y1, 5); System.Threading.Thread.Sleep(80);
        mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
        try { Glide(x2, y2, steps); System.Threading.Thread.Sleep(80); }
        finally { mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero); }
    }
    public static void Click(int x, int y, bool right, bool dbl) {
        SetCursorPos(x, y);
        uint down = right ? 0x0008u : 0x0002u, up = right ? 0x0010u : 0x0004u;
        int n = dbl ? 2 : 1;
        for (int i = 0; i < n; i++) { mouse_event(down, 0, 0, 0, UIntPtr.Zero); mouse_event(up, 0, 0, 0, UIntPtr.Zero); }
    }
}
'@
}
[SbxNative]::SetProcessDPIAware() | Out-Null   # screenshot pixels == click coordinates

# ---- Locked-host fallback -------------------------------------------------------------------------
# When the HOST PC is locked, the sandbox's desktop session loses its display and input: SetCursorPos
# fails, GetForegroundWindow() is 0, CopyFromScreen throws "invalid handle", and SendInput-style calls
# silently do nothing. The apps keep running, so we fall back to:
#   - posted window messages for mouse/keys (the app's own input handling still runs, but there is no
#     real cursor: no OLE drag & drop, no system hover/tooltips, focus is whatever the app tracks itself)
#   - PrintWindow of every visible top-level window, composed at screen coordinates, for screenshots.
if (-not ('SbxPosted' -as [type])) {
    Add-Type -ReferencedAssemblies System.Drawing @'
using System;
using System.Text;
using System.Threading;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class SbxPosted {
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }
    [StructLayout(LayoutKind.Sequential)] struct GUITHREADINFO { public int cbSize; public int flags; public IntPtr hwndActive; public IntPtr hwndFocus; public IntPtr hwndCapture; public IntPtr hwndMenuOwner; public IntPtr hwndMoveSize; public IntPtr hwndCaret; public RECT rcCaret; }
    delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint f);
    [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder sb, int n);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
    [DllImport("user32.dll")] static extern bool GetKeyboardState(byte[] s);
    [DllImport("user32.dll")] static extern bool SetKeyboardState(byte[] s);
    [DllImport("user32.dll")] static extern uint MapVirtualKeyW(uint code, uint type);
    [DllImport("user32.dll")] static extern short VkKeyScanW(char c);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint tid, ref GUITHREADINFO i);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint f);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int v, int size);

    static int vx, vy;                       // virtual pointer (there is no real cursor in this mode)
    static IntPtr capture = IntPtr.Zero;     // window that got the button-down (mouse capture semantics)
    static IntPtr lastTarget = IntPtr.Zero;  // last window a mouse message went to; keys follow it

    /// True when the session accepts real input (host unlocked, sandbox session has a display).
    public static bool RealInput() { POINT p; GetCursorPos(out p); return SetCursorPos(p.X, p.Y); }
    public static void SetKeyTarget(IntPtr h) { if (h != IntPtr.Zero) lastTarget = h; }

    static void Post(uint msg, int x, int y, int wp) {
        POINT p; p.X = x; p.Y = y;
        IntPtr h = capture != IntPtr.Zero ? capture : WindowFromPoint(p);
        if (h == IntPtr.Zero) return;
        ScreenToClient(h, ref p);
        PostMessageW(h, msg, (IntPtr)wp, (IntPtr)(((p.Y & 0xFFFF) << 16) | (p.X & 0xFFFF)));
        lastTarget = h;
    }
    public static void Move(int x, int y, int steps) {
        if (steps < 1) steps = 1;
        int sx = vx, sy = vy;
        for (int i = 1; i <= steps; i++) { Post(0x0200, sx + (x - sx) * i / steps, sy + (y - sy) * i / steps, capture != IntPtr.Zero ? 1 : 0); Thread.Sleep(20); }
        vx = x; vy = y;
    }
    public static void Click(int x, int y, bool right, bool dbl) {
        Move(x, y, 3);
        uint down = right ? 0x0204u : 0x0201u, up = right ? 0x0205u : 0x0202u, again = right ? 0x0206u : 0x0203u;
        int mk = right ? 2 : 1;
        Post(down, x, y, mk); Thread.Sleep(40); Post(up, x, y, 0);
        if (dbl) { Thread.Sleep(70); Post(again, x, y, mk); Thread.Sleep(40); Post(up, x, y, 0); }
    }
    public static void Drag(int x1, int y1, int x2, int y2, int steps) {
        Move(x1, y1, 3);
        POINT p; p.X = x1; p.Y = y1; IntPtr h = WindowFromPoint(p);
        Post(0x0201, x1, y1, 1); capture = h; Thread.Sleep(80);
        try { Move(x2, y2, steps); Thread.Sleep(80); Post(0x0202, x2, y2, 0); }
        finally { capture = IntPtr.Zero; }
    }

    static IntPtr KeyTarget() {
        IntPtr h = lastTarget;
        if (h == IntPtr.Zero) return h;
        uint pid; uint tid = GetWindowThreadProcessId(h, out pid);
        GUITHREADINFO gi = new GUITHREADINFO(); gi.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
        if (GetGUIThreadInfo(tid, ref gi) && gi.hwndFocus != IntPtr.Zero) return gi.hwndFocus;
        // Chromium/WebView2: mouse lands on the legacy child HWND, keys belong to its parent widget.
        StringBuilder sb = new StringBuilder(128); GetClassNameW(h, sb, 128);
        if (sb.ToString() == "Chrome_RenderWidgetHostHWND") { IntPtr parent = GetParent(h); if (parent != IntPtr.Zero) return parent; }
        return h;
    }
    /// One key press with optional modifiers. Modifier state is lent to the target thread for the duration,
    /// because posted key messages do not update GetKeyState() on their own.
    public static bool Key(int vk, bool ctrl, bool shift, bool alt) {
        IntPtr h = KeyTarget(); if (h == IntPtr.Zero) return false;
        uint pid; uint tid = GetWindowThreadProcessId(h, out pid), me = GetCurrentThreadId();
        bool mods = ctrl || shift || alt;
        byte[] old = new byte[256], ks = new byte[256];
        bool attached = mods && AttachThreadInput(me, tid, true);
        if (attached) {
            GetKeyboardState(old); Array.Copy(old, ks, 256);
            if (ctrl) ks[0x11] |= 0x80; if (shift) ks[0x10] |= 0x80; if (alt) ks[0x12] |= 0x80;
            SetKeyboardState(ks);
        }
        try {
            int scan = (int)MapVirtualKeyW((uint)vk, 0);
            int l = 1 | (scan << 16) | (alt ? (1 << 29) : 0);
            PostMessageW(h, alt ? 0x0104u : 0x0100u, (IntPtr)vk, (IntPtr)l); Thread.Sleep(mods ? 50 : 15);
            PostMessageW(h, alt ? 0x0105u : 0x0101u, (IntPtr)vk, (IntPtr)(l | unchecked((int)0xC0000000))); Thread.Sleep(mods ? 70 : 20);
        }
        finally { if (attached) { SetKeyboardState(old); AttachThreadInput(me, tid, false); } }
        return true;
    }
    public static bool KeyForChar(char c, bool ctrl, bool shift, bool alt) {
        short vk = VkKeyScanW(c); if (vk == -1) return false;
        return Key(vk & 0xFF, ctrl, shift || (vk & 0x100) != 0, alt);
    }
    public static bool Text(string s) {
        IntPtr h = KeyTarget(); if (h == IntPtr.Zero) return false;
        foreach (char c in s) {
            short vk = VkKeyScanW(c);
            // Characters the layout can type with at most Shift go out as key presses (the target's own
            // TranslateMessage then produces the character); anything else (Hangul, AltGr symbols) as WM_CHAR.
            if (vk != -1 && (vk & 0x0600) == 0) Key(vk & 0xFF, false, (vk & 0x100) != 0, false);
            else { PostMessageW(h, 0x0102, (IntPtr)c, (IntPtr)1); Thread.Sleep(12); }
        }
        return true;
    }

    /// Screen-shaped picture built from PrintWindow of each visible top-level window (bottom to top).
    public static void Capture(System.Drawing.Bitmap bmp, int originX, int originY) {
        List<IntPtr> windows = new List<IntPtr>();
        EnumWindows(delegate(IntPtr h, IntPtr l) {
            int cloaked = 0;
            if (IsWindowVisible(h) && !IsIconic(h)) { DwmGetWindowAttribute(h, 14, out cloaked, 4); if (cloaked == 0) windows.Add(h); }
            return true;
        }, IntPtr.Zero);
        using (System.Drawing.Graphics g = System.Drawing.Graphics.FromImage(bmp)) {
            g.Clear(System.Drawing.Color.Black);
            for (int i = windows.Count - 1; i >= 0; i--) {
                RECT r; if (!GetWindowRect(windows[i], out r)) continue;
                int w = r.R - r.L, hgt = r.B - r.T;
                if (w <= 0 || hgt <= 0 || w > 16000 || hgt > 16000) continue;
                using (System.Drawing.Bitmap one = new System.Drawing.Bitmap(w, hgt)) {
                    bool ok;
                    using (System.Drawing.Graphics og = System.Drawing.Graphics.FromImage(one)) { IntPtr dc = og.GetHdc(); ok = PrintWindow(windows[i], dc, 2); og.ReleaseHdc(dc); }
                    if (ok) g.DrawImageUnscaled(one, r.L - originX, r.T - originY);
                }
            }
        }
    }
}
'@
}
$script:InputMode = 'real'
function Test-RealInput {
    # Cheap probe before every input call: the host can be locked or unlocked at any time.
    $real = [SbxPosted]::RealInput()
    $script:InputMode = if ($real) { 'real' } else { 'posted' }
    return $real
}
function Get-InputMode { return $script:InputMode }

$script:AE = [System.Windows.Automation.AutomationElement]
$script:TS = [System.Windows.Automation.TreeScope]
$script:CT = [System.Windows.Automation.ControlType]
$script:OutDir = if ($env:SBX_OUT) { $env:SBX_OUT } else { 'C:\sbx\work\results\adhoc' }
New-Item $script:OutDir -ItemType Directory -Force | Out-Null
$script:Report = [ordered]@{ tests = New-Object System.Collections.ArrayList; screenshots = New-Object System.Collections.ArrayList; notes = New-Object System.Collections.ArrayList }
$script:Launched = New-Object System.Collections.ArrayList
$script:ShotSeq = 0

# ---------------------------------------------------------------- windows / elements
function Get-TopWindows {
    $all = $script:AE::RootElement.FindAll($script:TS::Children, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($w in $all) {
        $c = $w.Current
        if (-not $c.Name -and $c.ClassName -eq 'Shell_TrayWnd') { continue }
        [pscustomobject]@{ Name = $c.Name; ProcessId = $c.ProcessId; ClassName = $c.ClassName; Rect = "$($c.BoundingRectangle)"; Element = $w }
    }
}

function Get-Window {
    # Title matches exactly first, then as substring. Without arguments returns the foreground window.
    param([string]$Title, [int]$ProcessId)
    if (-not $Title -and -not $ProcessId) {
        $h = [SbxNative]::GetForegroundWindow()
        if ($h -eq [IntPtr]::Zero) { return $null }
        return $script:AE::FromHandle($h)
    }
    $wins = @(Get-TopWindows)
    if ($ProcessId) { $wins = @($wins | Where-Object ProcessId -eq $ProcessId) }
    if ($Title) {
        $hit = $wins | Where-Object Name -eq $Title | Select-Object -First 1
        if (-not $hit) { $hit = $wins | Where-Object { $_.Name -like "*$Title*" } | Select-Object -First 1 }
        if ($hit) { return $hit.Element } else { return $null }
    }
    if ($wins.Count) { return $wins[0].Element } else { return $null }
}

function Wait-Window {
    param([string]$Title, [int]$ProcessId, [int]$TimeoutSec = 20)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    do {
        $w = Get-Window -Title $Title -ProcessId $ProcessId
        if ($w) { return $w }
        Start-Sleep -Milliseconds 300
    } while ((Get-Date) -lt $deadline)
    throw "window not found within ${TimeoutSec}s (title='$Title' pid=$ProcessId)"
}

function Find-Element {
    # -Id = AutomationId, -Name = accessible name (button text, label...), -ControlType = Button/Edit/Text/...
    param($Root, [string]$Id, [string]$Name, [string]$ControlType, [int]$TimeoutSec = 5, [switch]$All)
    if (-not $Root) { $Root = Get-Window }
    if (-not $Root) { throw 'Find-Element: no root window' }
    $conds = @()
    if ($Id) { $conds += New-Object System.Windows.Automation.PropertyCondition($script:AE::AutomationIdProperty, $Id) }
    if ($Name) { $conds += New-Object System.Windows.Automation.PropertyCondition($script:AE::NameProperty, $Name) }
    if ($ControlType) {
        $ct = $script:CT.GetField($ControlType).GetValue($null)
        $conds += New-Object System.Windows.Automation.PropertyCondition($script:AE::ControlTypeProperty, $ct)
    }
    if ($conds.Count -eq 0) { throw 'Find-Element: give -Id, -Name or -ControlType' }
    $cond = if ($conds.Count -eq 1) { $conds[0] } else { New-Object System.Windows.Automation.AndCondition(, [System.Windows.Automation.Condition[]]$conds) }
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    do {
        if ($All) { $r = $Root.FindAll($script:TS::Descendants, $cond); if ($r.Count) { return $r } }
        else { $r = $Root.FindFirst($script:TS::Descendants, $cond); if ($r) { return $r } }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $deadline)
    throw "element not found (id='$Id' name='$Name' type='$ControlType')"
}

function Resolve-Target {
    # 'id:btnOk' | 'name:확인' | 'id:txt;type:Edit' -> element
    param([string]$Target, $Root, [int]$TimeoutSec = 5)
    $p = @{ Root = $Root; TimeoutSec = $TimeoutSec }
    foreach ($part in $Target -split ';') {
        $k, $v = $part -split ':', 2
        switch ($k.Trim().ToLower()) {
            'id' { $p.Id = $v } 'name' { $p.Name = $v } 'type' { $p.ControlType = $v }
            default { throw "bad target '$Target' (use id:, name:, type:)" }
        }
    }
    Find-Element @p
}

function Get-ElementTree {
    param($Root, [int]$MaxDepth = 8, [int]$MaxNodes = 400)
    if (-not $Root) { $Root = Get-Window }
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $out = New-Object System.Collections.ArrayList
    $stack = New-Object System.Collections.Stack
    $stack.Push(@($Root, 0))
    while ($stack.Count -and $out.Count -lt $MaxNodes) {
        $el, $d = $stack.Pop()
        $c = $el.Current
        $r = $c.BoundingRectangle
        $typeName = $c.ControlType.ProgrammaticName.Replace('ControlType.', '')
        $rectText = $null
        if (-not $r.IsEmpty) { $rectText = '{0},{1},{2},{3}' -f [int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height }
        $node = [ordered]@{ depth = $d; type = $typeName; name = $c.Name; id = $c.AutomationId; cls = $c.ClassName; enabled = $c.IsEnabled; rect = $rectText }
        [void]$out.Add($node)
        if ($d -ge $MaxDepth) { continue }
        $kids = New-Object System.Collections.ArrayList
        $ch = $walker.GetFirstChild($el)
        while ($ch) { [void]$kids.Add($ch); $ch = $walker.GetNextSibling($ch) }
        for ($i = $kids.Count - 1; $i -ge 0; $i--) { $stack.Push(@($kids[$i], ($d + 1))) }
    }
    return $out
}

# ---------------------------------------------------------------- actions
function Start-App {
    param([Parameter(Mandatory)][string]$Path, [string]$Arguments, [string]$WindowTitle, [int]$TimeoutSec = 30)
    $sp = @{ FilePath = $Path; PassThru = $true }
    if ($Arguments) { $sp.ArgumentList = $Arguments }
    $wd = Split-Path $Path -Parent
    if ($wd) { $sp.WorkingDirectory = $wd }
    $p = Start-Process @sp
    [void]$script:Launched.Add($p)
    # Wait for the app window, but return early on loader/runtime error dialogs ("X.exe - System Error",
    # ".NET required"), which are titled with the exe name and may belong to another process (csrss).
    $exe = Split-Path $Path -Leaf
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    do {
        if ($WindowTitle) { $w = Get-Window -Title $WindowTitle } else { $w = Get-Window -ProcessId $p.Id }
        if ($w) { return $w }
        $err = Get-TopWindows | Where-Object { $_.Name -like "*$exe*" } | Select-Object -First 1
        if ($err) { throw "launch failed: error dialog '$($err.Name)' appeared (missing runtime/DLL?). Take a screenshot to read it." }
        if ($p.HasExited) { throw "launch failed: process exited immediately (exit code $($p.ExitCode))" }
        Start-Sleep -Milliseconds 300
    } while ((Get-Date) -lt $deadline)
    throw "launch: no window within ${TimeoutSec}s (title='$WindowTitle')"
}

function Stop-LaunchedApps {
    foreach ($p in $script:Launched) { try { if (-not $p.HasExited) { $p.Kill() } } catch {} }
    $script:Launched.Clear()
}

function Set-Foreground {
    param($Window)
    if (-not $Window) { return }
    $h = [IntPtr]$Window.Current.NativeWindowHandle
    # SW_RESTORE only when minimized: restoring unconditionally would un-maximize a maximized window
    # and move every coordinate the caller took from the previous screenshot.
    if ($h -ne [IntPtr]::Zero) { if ([SbxNative]::IsIconic($h)) { [SbxNative]::ShowWindow($h, 9) | Out-Null }; [SbxNative]::SetForegroundWindow($h) | Out-Null }
    try { $Window.SetFocus() } catch {}
    if ($h -ne [IntPtr]::Zero -and -not (Test-RealInput)) { [SbxPosted]::SetKeyTarget($h) }   # locked host: keys go here until a click picks a child
    Start-Sleep -Milliseconds 150
}

function Get-Center($Element) {
    $r = $Element.Current.BoundingRectangle
    if ($r.IsEmpty) { throw "element has no screen rectangle (offscreen?): $($Element.Current.Name)" }
    return @([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2))
}

function Get-Hwnd($Element) { return [IntPtr]$Element.Current.NativeWindowHandle }

function Invoke-Element {
    # Pattern-based activation (no mouse movement); then Win32 BM_CLICK for classic buttons; then a real click.
    param([Parameter(Mandatory)]$Element)
    $pats = $Element.GetSupportedPatterns()
    foreach ($pat in $pats) {
        switch ($pat.ProgrammaticName) {
            'InvokePatternIdentifiers.Pattern' { $Element.GetCurrentPattern($pat).Invoke(); return 'invoke' }
            'TogglePatternIdentifiers.Pattern' { $Element.GetCurrentPattern($pat).Toggle(); return 'toggle' }
            'SelectionItemPatternIdentifiers.Pattern' { $Element.GetCurrentPattern($pat).Select(); return 'select' }
            'ExpandCollapsePatternIdentifiers.Pattern' { $Element.GetCurrentPattern($pat).Expand(); return 'expand' }
        }
    }
    $h = Get-Hwnd $Element
    if ($h -ne [IntPtr]::Zero -and $Element.Current.ClassName -match 'Button') {
        [SbxNative]::ClickButton($h) | Out-Null; Start-Sleep -Milliseconds 150; return 'bm_click'
    }
    Click-Element $Element
    return 'click-fallback'
}

function Click-Point {
    param([Parameter(Mandatory)][int]$X, [Parameter(Mandatory)][int]$Y, [switch]$Right, [switch]$Double)
    if (Test-RealInput) { [SbxNative]::Click($X, $Y, [bool]$Right, [bool]$Double) }
    else { [SbxPosted]::Click($X, $Y, [bool]$Right, [bool]$Double) }
    Start-Sleep -Milliseconds 120
}

function Move-Pointer {
    # Hover: glide the real cursor to (X,Y) without pressing a button.
    param([Parameter(Mandatory)][int]$X, [Parameter(Mandatory)][int]$Y, [int]$Steps = 15)
    if (Test-RealInput) { [SbxNative]::Glide($X, $Y, $Steps) } else { [SbxPosted]::Move($X, $Y, $Steps) }
    Start-Sleep -Milliseconds 120
}

function Drag-Point {
    # Real left-button drag from (X,Y) to (ToX,ToY), moving in steps so drag thresholds and selection fire.
    param([Parameter(Mandatory)][int]$X, [Parameter(Mandatory)][int]$Y, [Parameter(Mandatory)][int]$ToX, [Parameter(Mandatory)][int]$ToY, [int]$Steps = 25)
    if (Test-RealInput) { [SbxNative]::Drag($X, $Y, $ToX, $ToY, $Steps) } else { [SbxPosted]::Drag($X, $Y, $ToX, $ToY, $Steps) }
    Start-Sleep -Milliseconds 150
}

function Click-Element {
    param([Parameter(Mandatory)]$Element, [switch]$Right, [switch]$Double)
    $x, $y = Get-Center $Element
    Click-Point -X $x -Y $y -Right:$Right -Double:$Double
}

function ConvertTo-SendKeysLiteral([string]$Text) { return [regex]::Replace($Text, '[+^%~(){}\[\]]', '{$0}') }

function Send-Keys {
    # Raw SendKeys syntax: '{ENTER}', '^a', '%{F4}', '{TAB 3}'. Use -Literal to type text as-is.
    param([Parameter(Mandatory)][string]$Keys, [switch]$Literal)
    if (-not (Test-RealInput)) { Send-PostedKeys $Keys -Literal:$Literal; Start-Sleep -Milliseconds 100; return }
    $k = if ($Literal) { ConvertTo-SendKeysLiteral $Keys } else { $Keys }
    [System.Windows.Forms.SendKeys]::SendWait($k)
    Start-Sleep -Milliseconds 100
}

function Send-PostedKeys {
    # Locked-host fallback for Send-Keys: the common SendKeys syntax, delivered as posted key messages.
    # Supported: plain text, {ENTER} {ESC} {TAB} {BACKSPACE} {DEL} arrows {HOME} {END} {PGUP} {PGDN} {F1}-{F12}
    # {SPACE}, "{KEY n}" repeats, escaped {+} {^} {%} {~} {(} {)} {{} {}}, "~" for Enter, and ^ + % modifiers
    # on the next key. Parenthesised groups like "+(abc)" are not supported.
    param([Parameter(Mandatory)][string]$Keys, [switch]$Literal)
    if ($Literal) { if (-not [SbxPosted]::Text($Keys)) { throw 'posted keys: no target window yet (click the window first)' }; return }
    $named = @{ ENTER = 13; ESC = 27; ESCAPE = 27; TAB = 9; BACKSPACE = 8; BS = 8; BKSP = 8; DELETE = 46; DEL = 46; INSERT = 45; INS = 45
        UP = 38; DOWN = 40; LEFT = 37; RIGHT = 39; HOME = 36; END = 35; PGUP = 33; PGDN = 34; SPACE = 32 }
    1..12 | ForEach-Object { $named["F$_"] = 111 + $_ }
    $ctrl = $false; $shift = $false; $alt = $false
    foreach ($m in [regex]::Matches($Keys, '\{([^}]+|\})\}|[\s\S]')) {
        $t = $m.Value; $ok = $true
        if ($t -eq '^') { $ctrl = $true; continue }
        if ($t -eq '+') { $shift = $true; continue }
        if ($t -eq '%') { $alt = $true; continue }
        if ($t -eq '(' -or $t -eq ')') { throw 'posted keys: grouped modifiers like +(abc) are not supported while the host is locked' }
        if ($t -eq '~') { $ok = [SbxPosted]::Key(13, $ctrl, $shift, $alt) }
        elseif ($m.Groups[1].Success) {
            $name, $count = $m.Groups[1].Value -split ' ', 2
            $n = if ($count) { [int]$count } else { 1 }
            if ($named.ContainsKey($name.ToUpper())) { for ($i = 0; $i -lt $n; $i++) { $ok = [SbxPosted]::Key($named[$name.ToUpper()], $ctrl, $shift, $alt) } }
            elseif ($name.Length -eq 1) { $ok = if ($ctrl -or $alt) { [SbxPosted]::KeyForChar([char]$name, $ctrl, $shift, $alt) } else { [SbxPosted]::Text($name * $n) } }
            else { throw "posted keys: key {$name} is not supported while the host is locked" }
        }
        elseif ($ctrl -or $alt) { $ok = [SbxPosted]::KeyForChar([char]$t, $ctrl, $shift, $alt) }
        elseif ($shift) { $ok = [SbxPosted]::KeyForChar([char]$t, $false, $true, $false) }
        else { $ok = [SbxPosted]::Text($t) }
        if (-not $ok) { throw 'posted keys: no target window yet (click the window first)' }
        $ctrl = $false; $shift = $false; $alt = $false
    }
}

function Set-ElementText {
    param([Parameter(Mandatory)]$Element, [Parameter(Mandatory)][AllowEmptyString()][string]$Text)
    $vp = $null
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp) -and -not $vp.Current.IsReadOnly) {
        $vp.SetValue($Text); return 'value'
    }
    $h = Get-Hwnd $Element
    if ($h -ne [IntPtr]::Zero -and $Element.Current.ClassName -match 'Edit|ComboBox') {
        if ([SbxNative]::SetText($h, $Text)) { return 'wm_settext' }
    }
    try { $Element.SetFocus() }
    catch { $top = Get-Window; if ($top) { Set-Foreground $top }; Click-Element $Element }   # focus by clicking
    Start-Sleep -Milliseconds 100
    Send-Keys '^a'
    if ($Text) { Send-Keys $Text -Literal } else { Send-Keys '{DEL}' }
    return 'keys'
}

function Get-ElementText {
    param([Parameter(Mandatory)]$Element)
    $p = $null
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) { return $p.Current.Value }
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$p)) { return $p.DocumentRange.GetText(-1) }
    $h = Get-Hwnd $Element
    if ($h -ne [IntPtr]::Zero) { return [SbxNative]::GetText($h) }   # classic Win32 controls (WM_GETTEXT)
    return $Element.Current.Name
}

# ---------------------------------------------------------------- screenshots / report
function Save-Screenshot {
    # Full virtual screen by default; -Window crops to that window. Returns the guest path.
    param([string]$Name = 'shot', $Window)
    $script:ShotSeq++
    $safe = ($Name -replace '[^\w\-]', '_')
    $path = Join-Path $script:OutDir ('{0:d2}-{1}.png' -f $script:ShotSeq, $safe)
    if ($Window) {
        $r = $Window.Current.BoundingRectangle
        $x, $y, $w, $h = [int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height
    }
    else {
        $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
        $x, $y, $w, $h = $b.Left, $b.Top, $b.Width, $b.Height
    }
    $bmp = New-Object System.Drawing.Bitmap $w, $h
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        try { $g.CopyFromScreen($x, $y, 0, 0, $bmp.Size) }
        catch {
            # Host locked: the session has no display to copy from. Compose the windows instead.
            $g.Dispose(); $g = $null
            [SbxPosted]::Capture($bmp, $x, $y)
            $script:InputMode = 'posted'
        }
        $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    }
    finally { if ($g) { $g.Dispose() }; $bmp.Dispose() }
    [void]$script:Report.screenshots.Add([ordered]@{ name = $Name; file = (Split-Path $path -Leaf); origin = "$x,$y"; size = "${w}x$h" })
    return $path
}

function Assert-Equal {
    # Records a check; never throws, so one failure doesn't hide the rest.
    param([Parameter(Mandatory)][string]$Name, $Expected, $Actual)
    $pass = "$Expected" -eq "$Actual"
    [void]$script:Report.tests.Add([ordered]@{ name = $Name; expected = "$Expected"; actual = "$Actual"; pass = $pass })
    $mark = if ($pass) { 'PASS' } else { 'FAIL' }
    Write-Host "[$mark] $Name  expected='$Expected' actual='$Actual'"
    return $pass
}

function Assert-True {
    param([Parameter(Mandatory)][string]$Name, [bool]$Condition, [string]$Detail)
    [void]$script:Report.tests.Add([ordered]@{ name = $Name; expected = 'true'; actual = "$Condition"; pass = $Condition; detail = $Detail })
    $mark = if ($Condition) { 'PASS' } else { 'FAIL' }
    Write-Host "[$mark] $Name $Detail"
    return $Condition
}

function Add-Note([string]$Text) { [void]$script:Report.notes.Add($Text); Write-Host "note: $Text" }
function Get-SbxReport { return $script:Report }
function Get-SbxOutDir { return $script:OutDir }

Export-ModuleMember -Function *
