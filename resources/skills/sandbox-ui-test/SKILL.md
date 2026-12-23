---
name: sandbox-ui-test
description: Run UI verification of a Windows desktop app (WPF/WinForms, C++ Win32/MFC/Qt, Electron, or an installer) inside Windows Sandbox, so the agent's mouse/keyboard/screenshots never touch the user's real desktop and they can keep working. Use ONLY when the user explicitly asks to test in a sandbox — e.g. "sandbox 환경에서 시험 진행해줘", "샌드박스에서 UI 테스트해줘", "윈도우 샌드박스로 검증해줘", "test this in the sandbox". Do not use for ordinary UI testing requests that don't mention a sandbox, for web testing in a browser, or for Codex/Claude permission "sandbox" settings.
---

# Sandbox UI Test

Drive a Windows desktop app inside **Windows Sandbox** from the host. All UI input happens on the
sandbox's own desktop, so the user's mouse, keyboard and screen stay free. Nothing needs to be
installed in the sandbox except the app's own runtime prerequisites.

Everything goes through one host script, which prints JSON:

```
pwsh -NoProfile -ExecutionPolicy Bypass -File "{{SKILL_DIR}}/scripts/sbx.ps1" <command> [options]
```

(Use `powershell.exe` if `pwsh` is missing. Below, `sbx` means that whole invocation.)

<!-- only:codex -->
Windows Sandbox and Hyper-V cannot be driven from inside the codex sandbox: request escalated permissions for every `sbx` command.
<!-- /only -->

## How it works (so you can reason about failures)

- `sbx start` boots a fresh sandbox (~15s), maps folders, opens its desktop session and minimizes
  the window. State is lost on stop, so every session starts from a clean Windows.
- Guest folders: `C:\sbx\app` = the app's build folder (read-only), `C:\sbx\work` = this run's
  folder (read-write, results land here), `C:\sbx\tools` = guest scripts, `C:\sbx\cache` = installers.
- On the host, the run folder is `~/.sandbox-ui-test/runs/<timestamp>/`. Screenshots and reports are
  written there, and you look at them as images:
<!-- only:claude -->
  with the Read tool (PNG files render as images).
<!-- /only -->
<!-- only:codex -->
  with the `view_image` tool.
<!-- /only -->
<!-- only:agy,opencode -->
  with your file viewing tool, which shows PNG files as images.
<!-- /only -->
- Commands run in the sandbox's logged-in desktop session (`wsb exec -r ExistingLogin`), which is why
  UI Automation, clicks and screenshots work even while the sandbox window is minimized.
- **Only one Windows Sandbox can run at a time** (OS limit), and the session state in
  `~/.sandbox-ui-test/session.json` is shared by every agent session on this PC (Claude, codex, agy,
  opencode). If `start` reports that a sandbox or session is already running, it may be the user's own
  sandbox or another agent session that is in the middle of a test. Don't `stop`, `-Restart` or drive it without asking the
  user first.

## Workflow

### 1. Build the app on the host

Build it first, and know the output folder or exe path. For .NET, either publish self-contained or
pass the matching runtime as a prerequisite. A framework-dependent build is fine, and it also proves
the app works on a clean machine once the runtime is installed.

### 2. Start the sandbox with prerequisites

```
sbx start -App <build folder or exe> -Prereqs <list>
```

| Prereq | Meaning | Time |
|---|---|---|
| `desktop:8.0` / `desktop:10.0` | .NET runtime + Windows Desktop runtime (WPF/WinForms) | ~5s |
| `dotnet:9.0`, `aspnet:8.0` | .NET runtime / + ASP.NET Core runtime | ~5s |
| `vcredist-dlls` (`:all` adds x86) | Copies the host's installed VC++ 14.x DLLs (incl. debug `*d.dll`) into the guest System32 | ~2s |
| `vcredist` (`:x86`) | Official VC++ redistributable installer | ~4 min (MSI stall, see below) |
| `webview2` | Registers the guest's built-in WebView2 runtime files (Tauri, WinUI, WebView2 apps need it) | ~1s |
| `C:\path\to\file.msi` / `.zip` | MSI installed quietly; zip extracted to `C:\sbx\opt\<name>` | varies |

Prereq downloads are cached in `~/.sandbox-ui-test/cache`, so only the first use downloads anything.
Other options: `-NoNetwork` isolates the guest, `-MemoryMB 8192`, `-ShowWindow` keeps the window
visible, `-Restart` replaces this tool's running session, and `-AppWritable` lets the app write next
to its exe. Without the right runtime the app usually shows a ".NET/VC++ missing" dialog instead of
its window. If you see that, add the prereq with `sbx install -Prereqs ...`; you don't need to restart.

### 3. Learn the UI before writing assertions

Launch the app and dump its accessibility tree, so you can target controls by AutomationId or name
instead of guessing pixel coordinates:

```
sbx step launch                                  # launches the -App exe (or -Target C:\sbx\app\x.exe)
sbx step tree -Window "<title substring>"        # controls: type, name, id, rect
sbx step shot                                    # full screenshot -> open the returned path
```

### 4a. Scenario mode (default for repeatable checks)

Write a PowerShell scenario on the host. Start from `templates/scenario-template.ps1` and save it in
the user's project (e.g. `tests/sandbox/<feature>.ps1`) so it can be rerun later. Then run it:

```
sbx run -Scenario tests/sandbox/login.ps1
```

The scenario runs inside the sandbox with `UiDriver` already imported (the API is below). The JSON
result has the pass/fail summary, the failed checks, screenshot paths and the error, if any. Launched
apps are closed afterwards unless you pass `-KeepOpen`.

### 4b. Interactive mode (exploration, or apps without accessibility info)

Act one step at a time and look at the screenshot after each step, like computer use but inside the
sandbox. A resident agent in the guest serves each step in about 1.5–2.5s, and sbx falls back to a
slower one-shot mode on its own if the agent dies:

```
sbx step invoke -Window Calc -Target id:btn7        # UIA invoke, no mouse
sbx step click  -Window Calc -Target "name:확인"      # real mouse click on the element's center
sbx step click  -X 640 -Y 412                        # raw coordinates from the last screenshot
sbx step move   -X 0 -Y 400                          # hover only: glides the real cursor, no button
sbx step drag   -X 30 -Y 150 -ToX 300 -ToY 250       # real left-button drag (selection, drag & drop)
sbx step type   -Window Calc -Target id:txtName -Value "홍길동"
sbx step keys   -Value "{ENTER}"                     # SendKeys syntax: ^a, %{F4}, {TAB 3}
sbx step read   -Window Calc -Target id:display
sbx step windows | sbx step close -Window Calc
```

State-changing steps return a `screenshot` path. Every image you open stays in the conversation and
is re-sent on every turn, so check the result as text first (`step read`, `step tree`) and open an
image only when text can't tell (layout, colour, focus, rendering). Take those with `-Crop` (the
target window only), and pass `-NoShot` to steps you check as text. Before reporting a pass, still
look at one or two final screenshots yourself. Coordinates are real screen pixels of the guest
(`screenSize` in the result). If the image you see is scaled, convert the coordinates back. Pass
`-SettleMs 1500` for slow transitions.

Good scenarios can come out of interactive exploration: once a flow works, write it down as a
scenario.

### 5. Report and clean up

Tell the user what passed and failed, give the evidence (key screenshots you looked at, and the
report path), and say what you think caused each failure. Then run `sbx stop`, unless the user wants
to look at the sandbox: `sbx show` restores its window. `sbx status` shows the session, agent and
cache. Run folders pile up in `~/.sandbox-ui-test/runs` (screenshots are a few MB each). Offer to
delete old ones if there are many.

## UiDriver API (inside scenarios)

| Function | Use |
|---|---|
| `Start-App -Path C:\sbx\app\X.exe [-Arguments s] [-WindowTitle t]` | launch, wait for the window, return it |
| `Wait-Window -Title t [-TimeoutSec n]` / `Get-Window -Title t` | exact title first, then substring |
| `Find-Element -Root $win -Id x \| -Name x [-ControlType Button]` | waits up to `-TimeoutSec` (5s) |
| `Invoke-Element $el` | Invoke/Toggle/Select/Expand pattern; falls back to a real click |
| `Click-Element $el [-Right] [-Double]` / `Click-Point -X -Y` | real mouse input |
| `Move-Pointer -X -Y` / `Drag-Point -X -Y -ToX -ToY` | hover without a button / real left drag; both glide in steps |
| `Get-InputMode` | `real`, or `posted` when the host is locked (see Known limits) |
| `Set-ElementText $el 'text'` / `Get-ElementText $el` | ValuePattern, with a keyboard fallback |
| `Send-Keys '^s'` / `Send-Keys 'literal text' -Literal` | keyboard to the focused window |
| `Set-Foreground $win` | needed before real clicks or keys |
| `Save-Screenshot 'name' [-Window $win]` | evidence; listed in the report |
| `Assert-Equal 'name' $expected $actual` / `Assert-True 'name' $cond` | records a check without throwing |
| `Add-Note 'text'` / `Get-ElementTree -Root $win` | extra info for the report |

Prefer pattern-based actions (`Invoke-Element`, `Set-ElementText`, `Get-ElementText`): they don't
depend on layout, DPI or focus, so they are stable. In the sandbox, classic Win32/MFC controls show up
as bare `Pane`s without UIA patterns. These three functions detect that and talk to the control's HWND
directly (`BM_CLICK`, `WM_SETTEXT`, `WM_GETTEXT`), so the same scenario code works for WPF and Win32
alike. In `step tree`, the `cls` column (Edit, Button, Static…) shows the real control kind.

Use real clicks and keys when the point of the test is input behaviour, for custom-drawn controls, or
when nothing else exposes the control. Real input tests the app's actual keyboard handling, so a
plain Win32 window may legitimately ignore Ctrl+A or Enter-for-default-button. Report that as an app
finding, not a tool failure.

Assertions don't throw, so one failure doesn't hide the rest. An uncaught exception stops the
scenario and saves an `error` screenshot. `Start-App` fails within a few seconds, with the dialog
title, when a missing-runtime or missing-DLL dialog appears instead of the app.

Scenario and `exec` scripts may contain Korean or other non-ASCII text. sbx re-encodes them as UTF-8
with BOM, because the guest's Windows PowerShell 5.1 would otherwise read them as CP949 and break.

## App-type specifics

Read `references/app-types.md` when the target isn't WPF/WinForms. It covers how Win32/MFC/Qt and
Electron expose (or don't expose) UIA, and how to test installers themselves. Read
`references/troubleshooting.md` when something fails: it has known Windows Sandbox quirks with
their causes and fixes.

## Known limits

- MSI installs stall about **120s per MSI package** inside Windows Sandbox (seen in the signature/SRP
  verification step; the cause wasn't found, and disabling SRP didn't help). Prefer zip or DLL-copy
  prereqs. When testing an installer itself, budget for this delay and don't report it as an app bug.
- One sandbox at a time, so run tests sequentially. Each `start` is a clean machine: nothing
  persists except files under the run folder and the cache.
- Same OS build as the host. There's no Microsoft Store in the guest. The WebView2 runtime files are
  present but need `-Prereqs webview2`, and Chromium DevTools (CDP) can't be enabled for WebView2 apps in
  the guest, so CDP-based test harnesses don't work there (see `references/app-types.md`).
- **A locked host changes the mode.** While the host PC is locked the sandbox desktop has no display and
  no real input. sbx then drives the app with posted window messages and takes screenshots by composing
  PrintWindow images; each step result says `"inputMode": "posted"` (otherwise `"real"`). Clicks, hover
  moves, mouse-drag selection, text and key combos (Ctrl/Shift/Alt) still reach the app, so most checks
  keep working unattended. Real drag & drop (OLE/HTML5), system tooltips and foreground-window behaviour
  are not exercised in that mode: say so in the report and re-run those checks when the host is unlocked.
- `exec -Code` is for quote-free one-liners such as `& C:\sbx\work\x.ps1 arg`. Put anything with
  quotes in a file and use `exec -File`.
