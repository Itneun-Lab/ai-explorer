---
name: tab-schedule
description: Use when the user asks to schedule a prompt for THIS AI Explorer tab to run later or repeatedly, or to list, pause or delete such schedules (예약해줘, 매일 밤 10시에, 내일 아침 9시에 한 번, 예약 목록, 예약 삭제, 예약 꺼줘). The AI Explorer app that hosts this terminal types the prompt into this same conversation at that time, reopening the tab if it is closed. Use this instead of the CLI's own in-session timers (/loop, cron tools). Not for Claude Code's cloud scheduled agents (/schedule), OS cron or Task Scheduler jobs, or reminders outside AI Explorer.
---

# Tab schedules (AI Explorer)

## Overview
The AI Explorer app runs this terminal. A schedule makes the app type a prompt into **this tab's conversation** at a set time (every day at HH:MM, on some weekdays, or once), as if the user typed it. If the tab is closed, resting or its CLI has exited by then, the app reopens it on the same conversation first. The app must be running at that time. The user sees schedules and their run log under the clock button at the top of the app, and can turn them off there.

<!-- only:claude -->
Do not also set the same work with `/loop`, CronCreate or another in-session timer: those stop when this CLI exits, the app cannot see them, and with both the prompt runs twice. If such a timer already exists for the same work, tell the user and offer to delete it (CronDelete) once the schedule is added.
<!-- /only -->

<!-- only:agy -->
This CLI cannot be scheduled (the app cannot tell when its work ends). Tell the user to ask in a Claude or Codex tab of AI Explorer instead, and stop.
<!-- /only -->

## Run
`powershell.exe -NoProfile -ExecutionPolicy Bypass -File "{{SKILL_DIR}}/scripts/tab-schedule.ps1" <command> ...`
<!-- only:codex -->
The script writes into the app's data folder (%APPDATA%), so run it outside the sandbox: request escalated permissions for this command.
<!-- /only -->

## Add a schedule
1. **Write the prompt so it stands on its own.** When it runs, the conversation may have been compacted and the user may be away: say what to do, which rules to follow, and what to report at the end. Do not rely on "as discussed above".
2. Save it to a temp file **outside the repository**, as UTF-8 without BOM.
3. Run one of:
   - `add -Name "<short name>" -Daily 22:03 -PromptFile "<file>"` (every day)
   - `add -Name "<short name>" -Daily 09:00 -Days mon,wed,fri -PromptFile "<file>"` (days: sun mon tue wed thu fri sat)
   - `add -Name "<short name>" -At "2026-12-08 15:00" -PromptFile "<file>"` (once, within 30 days)
   Times are this PC's local time, 24-hour.
4. Tell the user, in their language, the next run time (`schedule.nextLocal`) and that they can see or turn it off under the clock button at the top of AI Explorer. Delete the temp file.

## Other commands
- `list` — this tab's schedules (`id`, `nextLocal`, `enabled`, `lastRun`).
- `runs [-Limit 20]` — recent runs of this tab's schedules and how their work ended.
- `enable -Id <id>`, `disable -Id <id>`, `run-now -Id <id>`.
- `remove -Id <id>` — ask the user before removing.
Only this tab's schedules are visible and changeable from here.

## Replies
The script prints the app's JSON reply (non-ASCII as `\uXXXX`; decode it when you read it).
- `ok: false` — tell the user the `message`. Do not retry with guessed values.
- Exit code 3 (`no-tab`) — this only works inside a Claude or Codex tab of AI Explorer; if the app was just updated, the user must reopen this tab once.
- Exit code 2 (`timeout`, `no-app`) — the result is unknown: run `list` before adding again, so the schedule is not added twice.
- Adding the same name, time and prompt again returns the existing schedule (`existed: true`).
