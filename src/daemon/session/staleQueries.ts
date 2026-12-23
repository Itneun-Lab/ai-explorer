/**
 * Terminal questions in replayed output that nobody waits for any more.
 *
 * A CLI asks its terminal things as it starts (cursor position, colours,
 * modes, version) and xterm answers whatever it parses. A tab whose screen
 * attaches late (restored at app start, a renderer reload, a screen rebuilt)
 * gets its log replayed, and xterm answered those old questions then: the
 * answers reached the CLI long after it had given up. A cursor-position
 * answer nobody asked for is read by the bundled ConPTY as the F3 key, which
 * Node hands the CLI as `ESC[[C` — a stray "C" in the input box after a
 * restart (fake codex, 1 in 5 restarts; every time, the CLI had got no answer
 * at all).
 *
 * Output older than QUERY_FRESH_MS is replayed without its questions; a newer
 * one may still be waited for (codex waits 2 s; answered live it takes ~5 ms),
 * so xterm still answers it. Questions draw nothing, so the screen is the same.
 */
export const QUERY_FRESH_MS = 1000;

// What xterm answers: DA1/DA2/DA3, DSR status and cursor position, DECRQM,
// XTVERSION, the kitty keyboard flags, OSC 4/10/11/12 colour queries and DECRQSS.
const QUERY = /\x1b\[(?:[>=]?0?c|\??[56]n|\??\d+\$p|>0?q|\?u)|\x1b\](?:1[0-2]|4;\d+);\?(?:\x07|\x1b\\)|\x1bP\$q[^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function stripTerminalQueries(data: string): string {
  return data.includes('\x1b') ? data.replace(QUERY, '') : data;
}

/** `data` as it should be replayed, given when it was printed. */
export function replayOutput(data: string, printedAt: number, now: number): string {
  return now - printedAt > QUERY_FRESH_MS ? stripTerminalQueries(data) : data;
}
