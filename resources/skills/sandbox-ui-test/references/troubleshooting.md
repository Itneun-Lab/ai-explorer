# Troubleshooting (verified on Windows 11 24H2+, wsb 0.8.x)

| Symptom | Cause | Fix |
|---|---|---|
| `start`: "another Windows Sandbox is running" / `0x800401F6 CO_E_APPSINGLEUSE` | OS allows a single sandbox | Ask the user, then `wsb stop --id <id>`, or use `sbx stop` if it's ours |
| `start` hangs at desktop session | `wsb connect` must run detached (it blocks until its window closes). sbx does this, but a dead `WindowsSandboxRemoteSession` can block | `sbx stop`, then `start` again |
| exec returns nothing | `wsb exec` can't return stdout | Always go through `sbx exec`, which captures output via files |
| ExistingLogin fails right after boot | No desktop session yet | sbx waits for one; if you call wsb yourself, run `wsb connect` first |
| App shows ".NET Desktop Runtime required" | Framework-dependent build, clean guest | `sbx install -Prereqs desktop:<ver>` |
| App shows "VCRUNTIME140.dll was not found" | Guest has no VC++ runtime | `sbx install -Prereqs vcredist-dlls` |
| Installer takes minutes | MSI stalls ~120s per package in Windows Sandbox (signature/SRP step; disabling SRP doesn't help) | Use zip/DLL prereqs; for installer tests raise `-TimeoutSec` |
| `element not found` | Wrong id or name, or control not created yet | `sbx step tree -Window ...` to see the real ids; raise `-TimeoutSec`; dialogs are separate top-level windows (`step windows`) |
| Real click lands in the wrong place | Window moved or not foreground, or coordinates taken from a scaled image | `Set-Foreground` first; use element-based clicks; convert from the scaled image size to `screenSize` |
| Black or blank screenshot | Desktop session not active | `sbx show` to check; restart the session |
| Typed Korean text garbled | SendKeys with an IME | Prefer `Set-ElementText` (ValuePattern), which bypasses the keyboard |
| Want to look at the sandbox | Window is minimized by default | `sbx show` / `sbx hide` |
| Scenario fails with "string is missing the terminator" near Korean text | Guest PS 5.1 reads BOM-less UTF-8 as CP949 | sbx re-encodes with BOM; if you copy scripts into the guest yourself, save them as UTF-8 with BOM |
| Win32 control found but `Invoke`/`Value` don't work | Classic controls are bare `Pane`s in sandbox UIA | UiDriver already uses BM_CLICK/WM_SETTEXT/WM_GETTEXT; complex controls need real clicks |
| A file written into the run folder on the host isn't listed in the guest for ~20s | The guest caches mapped-folder **directory listings** (opening a known path works immediately) | Refer to files by exact path; sbx sends host→guest signals via `wsb exec`, not by dropping files |
| `step` slow (~4–5s) and `mode: exec` | Resident agent not running | sbx restarts it automatically; check `sbx status` → `stepAgent` |
| WebView2 app (Tauri, WinUI, WebView2) shows "Could not find the WebView2 Runtime" | The runtime **files** are in `Program Files (x86)\Microsoft\EdgeWebView`, but their EdgeUpdate registry entries are missing | `-Prereqs webview2` registers the existing files (no download, ~1s) |
| CDP test harness can't connect: the DevTools port never opens | In the sandbox WebView2 ignores `--remote-debugging-port` from `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` and from the AdditionalBrowserArguments policy. Seen with runtime 157 at elevated and medium integrity, registered and fixed-folder; `WEBVIEW2_USER_DATA_FOLDER` still applies | Don't plan on CDP in the guest. Use screenshots with real `click`/`move`/`drag`/`keys`, and read results from files written to `C:\sbx\work` |
| `step tree` shows only `Chrome_WidgetWin_1` panes, no web content | Chromium builds its UIA tree lazily, and WebView2 hosts can't be given the flag that enables it (see above) | Interactive mode: screenshot, then coordinates |
| A maximized window was un-maximized after `step click`/`focus`, so coordinates from the last screenshot were off | `Set-Foreground` used to send `SW_RESTORE` every time | Fixed: it now restores only minimized windows |
| `exec -Code '...'` from Git Bash loses double quotes, or `''` inside breaks it | Quoting through bash → pwsh → sbx; `''` also closes a bash single-quoted string | Put code with quotes in a `.ps1` and run `exec -File`; keep `-Code` for quote-free one-liners |
| Hover-only UI (edge strip, hover menu, tooltip) never reacts | A click jumps the cursor, so nothing moved over the element first | `step move -X -Y` glides the real cursor without pressing a button |
| `step keys -Value '%{SPACE}'` fails with "Keyword SPACE is not valid" | SendKeys has no `{SPACE}` keyword | Use `'% '` (a literal space), or a real click on the window button |
| Steps report `"inputMode": "posted"`; real drag & drop does nothing; screenshots show a black desktop behind the windows | **The host PC is locked.** The sandbox desktop then has no display or input: `SetCursorPos` fails, `GetForegroundWindow()` is 0, `CopyFromScreen` throws "invalid handle" (핸들이 잘못되었습니다), and real clicks/keys silently do nothing. The guest has no console session, so `tscon` can't rescue it | Nothing to fix: sbx switches by itself to posted window messages for click/move/drag/keys and to a PrintWindow composite for screenshots, and back when the host is unlocked. Posted mode has no real cursor: OLE/HTML5 drag & drop, system tooltips and anything that checks the foreground window are not exercised. Run those checks while the host is unlocked |
| Posted keys fail with "no target window yet" | In posted mode keys go to the window of the last click (or `-Window`) | Click the window first, or pass `-Window` |
| Host-side test scripts that read the clipboard fail while the host is locked | The clipboard is not available on a locked desktop | Skip or stub clipboard checks for locked runs |
| `launch` reports "error dialog 'X.exe - 시스템 오류'" | Loader couldn't find a DLL (dialog belongs to csrss, not the app) | `sbx step shot` to read it, `sbx step invoke -Window "X.exe" -Target "name:확인"` to dismiss, then install the missing prereq |

Host mouse isolation is verified: during in-sandbox real-mouse tests, the host cursor was sampled
317 times and never moved.
