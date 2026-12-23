# App-type specifics

## WPF / WinForms (.NET)
- UIA support is excellent. Ask for (or add) `AutomationProperties.AutomationId` (WPF) or set
  `Name` / `AccessibleName` (WinForms; the control's `Name` becomes the AutomationId) on the controls
  you test. Stable IDs beat text matching, especially with localized UIs.
- Prereqs: `desktop:<channel>` matching the TargetFramework (net8.0-windows -> `desktop:8.0`).
  Self-contained publishes need nothing.
- WPF `TextBlock` has no ValuePattern, so `Get-ElementText` returns its Name, which is the displayed text.
  `TextBox` uses ValuePattern.

## C++ Win32 / MFC
- In the sandbox, standard controls appear in UIA as `Pane` elements with **no patterns**. The managed
  client-side Win32 providers fail to register there (`RegisterClientSideProviders` throws an NRE).
  AutomationId is still the numeric control ID (`id:1001`), Name is the caption, and `cls` is the window
  class (Edit, Button, Static, ComboBox). UiDriver falls back to HWND messages automatically:
  `Invoke-Element` → `BM_CLICK` (posted, so it never blocks on a modal dialog), `Set-ElementText` →
  `WM_SETTEXT`, `Get-ElementText` → `WM_GETTEXT`. All of these work while the window is in the background.
- ListView, TreeView and other complex common controls aren't covered by that fallback. Use real
  clicks and screenshots, or ask for UIA support in the app.
- Real keyboard behaviour depends on the app: a non-dialog window without a comctl32 v6 manifest
  ignores Ctrl+A in edits and Enter for the default button. That's a legitimate finding.
- Owner-drawn and custom-painted controls often expose nothing useful. Use `step shot` plus
  coordinate clicks, or `Click-Point` in scenarios, and verify with screenshots.
- Prereqs: `vcredist-dlls` (fast; includes the debug runtime `*d.dll` + `ucrtbased.dll` when the host
  has Visual Studio installed, so Debug builds run). Use `vcredist-dlls:all` for 32-bit apps. If an
  app needs other DLLs (Qt, OpenSSL, etc.), deploy them next to the exe. The sandbox is a clean
  machine, so missing-DLL dialogs there are real deployment bugs.
- MFC apps need `mfc140u.dll`, which `vcredist-dlls` also copies.

## Qt (Widgets / QML)
- Qt 5.x and 6.x expose UIA through the built-in accessibility bridge. Names come from
  `accessibleName` or the visible text, and `objectName` often isn't exposed. Ask the developer to
  set `accessibleName` on key widgets.
- Ship the Qt runtime with the app (windeployqt output folder) and pass that folder as `-App`.

## Electron / WebView2 / CEF
- Chromium exposes its accessibility tree lazily. Launch with `--force-renderer-accessibility`
  (`Start-App -Arguments '--force-renderer-accessibility'`) so `step tree` shows web content.
  HTML `aria-label` and `id` become Name and AutomationId only partially, so matching by Name is
  usually more reliable.
- If the tree is still empty, use interactive mode: screenshot, coordinate click, screenshot.
- The WebView2 runtime **files** are in the sandbox image but not registered, so WebView2 apps (Tauri,
  WinUI, WPF/WinForms WebView2) fail with "Could not find the WebView2 Runtime" until you pass
  `-Prereqs webview2`.
- Chromium DevTools (CDP) is not reachable in the sandbox for WebView2 hosts. `--remote-debugging-port`
  passed through `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` or the AdditionalBrowserArguments policy is
  ignored there, so a CDP test harness that works on the host won't connect in the guest. Test through
  real input and screenshots instead: `step move` for hover, `step drag` for drag and selection.
- When a program has to observe input (for example a terminal TUI checking which mouse reports reach it),
  have it log what it receives under `C:\sbx\work\` and read that file with `exec -File` afterwards.

## Installers (MSI / EXE setup)
- Map the folder that holds the installer with `-App`, then either run it silently and check the
  result, or drive the wizard interactively (`step launch -Target C:\sbx\app\setup.exe`, then
  `step tree` and `invoke`/`click` on Next, Install, Finish).
- Silent check example (scenario or `sbx exec -AsSystem`):
  `Start-Process msiexec -ArgumentList '/i C:\sbx\app\Product.msi /qn /l*v C:\sbx\work\results\msi.log' -Wait`,
  then check the installed files, registry keys, shortcuts and app launch.
- Expect about 120s per MSI package (Windows Sandbox quirk). Pass a larger `-TimeoutSec` to
  `exec` or `run`, for example 900, and tell the user the delay comes from the environment.
- Each `sbx start` is a pristine machine, which suits first-install testing. To test upgrades,
  install the old version, then the new one, in the same session.
