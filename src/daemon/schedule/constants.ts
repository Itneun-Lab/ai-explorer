/**
 * Tab schedules (docs/superpowers/specs/2026-12-07-tab-schedule-design.md):
 * limits and timings. The Enter timings come from real CLIs (plan, Task 0):
 * codex took 0 ms between paste and Enter as a newline, and needed 6.4 s to
 * echo an 8,000-character paste.
 */

/** How often runs and due times are checked. */
export const TICK_MS = 5_000;
/** First check after a client connects (lets tab auto-restore finish first). */
export const FIRST_TICK_AFTER_CLIENT_MS = 15_000;
/** First check after start-up when no client connects. */
export const FIRST_TICK_NO_CLIENT_MS = 60_000;
/** Within this long after the due time a run starts; later it is missed. */
export const GRACE_MS = 10 * 60_000;
/** Longest a run waits for its tab, counted from the due time. */
export const MAX_WAIT_MS = 3 * 60 * 60_000;
/** The user's last key in the tab must be this long ago. */
export const KEYED_QUIET_MS = 2 * 60_000;
/** A program a run saw in a CLI-off tab's shell must have ended this long ago. */
export const SHELL_QUIET_MS = 2 * 60_000;
/** Once a run has seen its tab busy (the CLI working, a program in its shell),
 *  it acts only at checks this far apart, never the moment the work ends. */
export const BUSY_RECHECK_MS = 10 * 60_000;
/** The CLI must have started at least this long ago… */
export const READY_MIN_AGE_MS = 3_000;
/** …and its output been quiet this long. */
export const READY_QUIET_MS = 3_000;
/** A reopened tab must be ready within this. */
export const READY_TIMEOUT_MS = 2 * 60_000;
/** Paste → Enter at least this far apart. */
export const ENTER_MIN_GAP_MS = 400;
/** Enter goes once the CLI has been quiet this long after the paste… */
export const ENTER_QUIET_MS = 500;
/** …waiting at most this long for it. */
export const ENTER_MAX_WAIT_MS = 30_000;
/** A delivered prompt that has not started work by then is noted and its tab freed. */
export const START_CHECK_MS = 60_000;
/** After a delivered prompt's work is done, watch this long for it to turn
 *  into a question (claude draws a late prompt) before freeing the tab. */
export const WATCH_AFTER_DONE_MS = 10_000;
/** A clock put back must stay so this long before schedules are moved to it
 *  (scheduleTime clockFix): a PC that starts with a wrong clock is set right
 *  soon after, and moving them for that would run or miss a slot twice. */
export const CLOCK_BACK_HOLD_MS = 10 * 60_000;
/** Notices kept while no client is connected. */
export const NOTICE_QUEUE_MAX = 20;
/** Run log rows kept. */
export const RUNS_KEEP = 200;
export const MAX_SCHEDULES = 30;
export const NAME_MAX = 60;
export const PROMPT_MAX = 8_000;
/** A one-time schedule may be at most this many days ahead. */
export const ONCE_MAX_DAYS = 30;
export const REQUEST_MAX_AGE_MS = 30_000;
export const REQUEST_MAX_BYTES = 64 * 1024;
export const REPLY_MAX_AGE_MS = 2 * 60_000;
/** Size a closed tab is reopened at (the client resizes it when it attaches). */
export const REOPEN_DIM = { cols: 120, rows: 30 } as const;
