---
name: hyperv-ui-test
description: Use when the user explicitly asks to test a Windows desktop app in a Hyper-V virtual machine, or to create, list, start or remove Hyper-V test environments (a base Windows image plus a product). Examples - "가상머신에서 시험 진행해줘", "Hyper-V 환경에서 UI 테스트해줘", "제품2 가상머신 환경 만들어줘", "VM 환경 목록 보여줘". Not for Windows Sandbox requests (use {{GROUP}}:sandbox-ui-test), ordinary UI testing that names no VM, or managing the user's own VMs.
---

# Hyper-V UI Test

Run UI tests of Windows desktop apps inside **Hyper-V VMs**, without touching the user's mouse, keyboard or
screen. The VMs are kept as environments: one read-only **base** image (clean Windows, autologon, test
agent), and per-product **environments** layered on it (differencing disk + a running `ready`
checkpoint). Starting an environment reverts it to `ready` in about 15s, so every test begins clean.

Compared with {{GROUP}}:sandbox-ui-test: several environments can exist, and several can run at once if RAM allows.
Products stay installed. Real installers run at normal speed (no MSI stall). Other Windows builds can be
used as bases. The guest UI driver is the same one (`UiDriver`, scenarios, step actions, installed with this
skill in `scripts/guest`), so scenarios written for one run on the other.

```
pwsh -NoProfile -ExecutionPolicy Bypass -File "{{SKILL_DIR}}/scripts/hv.ps1" <command> [options]
```

Below, `hv` means that invocation. Every command prints JSON with `ok`. On failure, `error` says what to
do next.

<!-- only:codex -->
Windows Sandbox and Hyper-V cannot be driven from inside the codex sandbox: request escalated permissions for every `hv` command.
<!-- /only -->

## Names: always ask the user

Before you `base`, `create` or `start` anything, ask the user for the name
<!-- only:claude -->
with AskUserQuestion.
<!-- /only -->
<!-- only:codex,agy,opencode -->
in your reply, then wait for their answer.
<!-- /only -->
Don't
choose a name yourself and don't reuse one from an example. The environment name becomes the Hyper-V VM
name the user sees in Hyper-V Manager.

- **Creating a base or environment:** suggest one or two names that fit (for example `제품명-버전`), and
  let the user pick or type their own.
- **Testing:** run `hv list` first. If the user didn't say which environment, or what they said matches
  several, ask them which one, listing the existing names as options. If none fits, offer to create one,
  and ask for its name.
- **Reusing a name:** if a name the user gave is already taken, say so and ask again.
- The script enforces this: `-Name` has no default.

## Workflow

1. **`hv list`** shows bases, environments, their state, the current `holder` (working folder, idle
   minutes), the `queue`, free RAM, and the storage root.
2. **No base yet?** Ask the user which **shut-down** VM to build it from, and for the base's name and the
   guest's local admin account. Then run:
   `hv base -Name <base> -SourceVM <vm> -User <u> -Password <p>`.
   This takes about 3–5 min. The source VM is only copied, never changed. The copy gets autologon, no
   lock/sleep/updates, prompt-free elevation and the agent, and is then frozen read-only. Never delete
   or edit a base that has environments.
3. **Create an environment** (asked name):
   `hv create -Name <env> -Base <base> [-App <build folder>] [-Prereqs desktop:10.0,vcredist] [-Install <setup.exe|msi> -InstallArgs '/S']`.
   - `-App` is copied to `C:\sbx\app`.
   - Prereqs: `desktop:X`, `dotnet:X`, `aspnet:X`, `vcredist[:x86]`, or a path to an `.msi`/`.exe`/`.zip`.
   - `-Install` runs the product installer silently.
   - This takes about 1.5–3 min. A failure rolls the VM back.
   - An installer with no silent mode: create without `-Install`, then `start`, `push` the installer,
     drive its wizard with `step`, and treat that as the test. Or ask the user to install it once by hand
     and checkpoint it.
4. **`hv start -Name <env>`** takes the environment and prints a **`lease`** token. It then reverts the
   environment to `ready`, refreshes the guest scripts, restarts the agent and checks the desktop.
   - **Pass `-Lease <token>` to every later command for that environment** (`step`, `run`, `exec`, `push`,
     `pull`, `stop`). Only the holder of the current token can drive it. Another agent or subagent you
     hand the environment to needs the token too. Two agents must never drive one environment at the same time.
   - `start -Lease <your token>` reverts an environment you already hold, for example between test items.
   - If RAM is short, ask the user before stopping anything else.
   - To test a new build of the app, `hv push -Name <env> -Lease <t> -Path <build folder>` after `start`.
   - **Busy?** See "Waiting for a busy environment" below.
5. **Test.**
   - **Scenario (repeatable):** `hv run -Name <env> -Lease <t> -Scenario tests/vm/<feature>.ps1`. Same
     scenario format and `UiDriver` API as {{GROUP}}:sandbox-ui-test; start from
     `{{SKILL_DIR}}/../sandbox-ui-test/templates/scenario-template.ps1`.
   - **Interactive:** `hv step <action> -Name <env> -Lease <t> ...`. Same actions and options as `sbx step`:
     windows, tree, shot, launch, wait, focus, invoke, click, rclick, dclick, move, drag, type, keys,
     read, close. Each step takes 1–4s. The guest screen is 1920x1080.
   - **Every image you open stays in the conversation and is re-sent on every turn.** State-changing
     steps return a `screenshot` path; you don't have to open each one.
     - Check the result as text first: `step read` (a control's text) or `step tree -Window <title>`.
     - Open an image only when text can't tell (layout, colour, focus, rendering), and take it with
       `-Crop` (the target window only). Pass `-NoShot` to steps whose result you check as text.
     - Repeated checks go in a scenario (`hv run -Scenario`): read its report, and open only the
       shots of failed steps.
     - Before reporting a pass, still look at one or two final screenshots yourself.
   - Learn the UI first: `step launch -Target C:\sbx\app\X.exe`, then `step tree -Window <title>`.
6. **`hv stop -Name <env> -Lease <t>`, then report.** Stopping hands the environment to the next queued
   session within seconds and frees the RAM. Nothing is lost, because `start` always reverts and the
   screenshots and reports stay on the host. Only use `hv remove` when the user asks for it.
   - Stop as soon as the last test command returns, before you write the report.
   - Stop on every exit path: when a test fails, when you give up, and when the user interrupts or
     changes the subject.
   - Don't hold the environment while you do other work, such as fixing the bug you found. Stop it, do
     the work, then `start` again; you queue if someone else has it by then.
   - If a result carries `othersWaiting`, others are queued behind you. Wrap up and stop.
   - The tool releases a lease on its own only when your agent session exits. An open session that
     forgot to stop blocks everyone behind it.
<!-- only:codex,agy,opencode -->
   - The tool finds your session from the process tree. If `start` warns that it could not, the lease
     will not be released when you exit: always `hv stop` yourself.
<!-- /only -->

## Waiting for a busy environment (queue)

Each environment has one holder and a first-come-first-served queue.

- If `start` fails because the environment is in use or others are queued, tell the user who holds it
  (`inUseBy` and idle minutes are in the error and in `hv list`). Then join the queue:
  `hv start -Name <env> -Wait`, run as a **background** command.
<!-- only:claude -->
  Use `run_in_background`: a foreground call would be cut off after 10 minutes.
  - Don't poll it. You are notified when it exits.
<!-- /only -->
<!-- only:codex,agy,opencode -->
  It can wait up to `-TimeoutSec`: run it so your tool does not cut it off (codex: let it keep running
  and read its output; agy: a background command; opencode: a long bash timeout, or a shorter
  `-TimeoutSec` and run it again).
  - Don't start a second copy while it waits.
<!-- /only -->
  - When it succeeds, its output holds your `lease`, and the environment has already been reverted
    and checked.
  - It gives up after `-TimeoutSec` (default 7200).
  - To leave the queue, stop that background task.
- A plain `start` never jumps the queue.
- A lease ends when its holder runs `stop`, or when the holder's agent session exits. A session
  that is still open but idle keeps its lease. If `idleMinutes` is large and the holder looks abandoned,
  ask the user. Only with their OK, `start -Force` takes the environment over, and the old holder's token
  stops working.
- **Lost your token** (for example after a context summary)? `hv list` shows `lease` under `holder` for
  environments your own session holds. Don't take a token that a parallel subagent got from its own
  `start`.

## Things that differ from the sandbox

- **The agent and apps it launches run elevated (High integrity).** A pass can hide bugs that only show up
  without admin rights. Use `step launch -Medium -Target <exe>` to start the app as a normal user. The
  elevated agent can still drive it. Say in the report which one you used.
- **Elevation is granted without a prompt.** An installer's UAC request doesn't block, but that also means
  UAC behaviour isn't being tested.
- **`exec -Code`/`-File` runs as admin over PowerShell Direct**, with no desktop. Use it for files,
  registry, services and silent installs. Add `-Desktop` to run in the logged-in session instead.
- **`screen`** grabs the VM console from the host, even when the agent is stuck.
- **Locked host PC:** VMs keep running. Real input while the host is locked has not been verified yet.
  Each step result has an `inputMode` field; report it if it is `posted`.
- **Don't open a test VM in Hyper-V Manager during a test.** An enhanced-session connection can take over
  the console session. `start` repairs this by reverting.
- **Different environments run side by side if RAM allows:** about 4 GB each, see `freeRamGB` in `list`.
  One environment serves one holder at a time; the rest wait in its queue.

Read `references/troubleshooting.md` when something fails.
