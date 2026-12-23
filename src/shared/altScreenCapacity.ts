/**
 * Keeps the alternate screen without scrollback (works around xterm 6.0).
 *
 * xterm's Buffer.resize lowers a buffer's line capacity only while the buffer
 * holds lines, and the alternate buffer is empty while the normal one is
 * shown. A resize to fewer rows in that state — a new terminal replaying a
 * tab's sizes (spawn 120x30, then its old slot 83x23), or a slot that shrank
 * before the CLI went full screen — leaves the alternate buffer room for more
 * lines than rows. A full-screen CLI that then scrolls it gives the alternate
 * screen scrollback (baseY > 0), and with `windowsPty` set a later grow keeps
 * that offset: the screen is drawn rotated, its bottom rows on top, until the
 * tab restarts (a tab moved from a 4-split to a 2-split group, 2026-12-22).
 *
 * Each time the alternate buffer is entered it has just been filled with
 * exactly `rows` blank lines and nothing has been written to it yet, so its
 * capacity is set to `rows` right then. That reaches into xterm's internals;
 * where they are missing it does nothing (src/build-checks/xtermBundle.test.ts
 * checks the builds that ship).
 *
 * Every terminal that replays a tab needs it: the tab's terminal
 * (TerminalInstance), the closed tab's picture (lastScreen.ts) and the remote
 * screen (remote-client TabView).
 */

interface AltLines {
  length: number;
  maxLength: number;
}

interface Internals {
  _core?: { buffers?: { alt?: { lines?: AltLines; ybase?: number } } };
}

/** The part of xterm's Terminal used here. */
export interface AltScreenTerm {
  readonly rows: number;
  readonly buffer: {
    onBufferChange(listener: (buffer: { type: string }) => void): { dispose(): void };
  };
}

/** Set the alternate buffer's capacity to the screen's rows if it was just
 *  entered with more. True when it changed something. */
export function fitAltCapacity(term: AltScreenTerm): boolean {
  const alt = (term as Internals)._core?.buffers?.alt;
  const lines = alt?.lines;
  if (!lines || typeof lines.maxLength !== 'number' || typeof lines.length !== 'number') return false;
  if (alt.ybase !== 0 || lines.length > term.rows || lines.maxLength <= term.rows) return false;
  lines.maxLength = term.rows;
  return true;
}

/** Apply fitAltCapacity whenever the terminal enters the alternate screen. */
export function keepAltScreenWithoutScrollback(term: AltScreenTerm): { dispose(): void } {
  return term.buffer.onBufferChange((buffer) => {
    if (buffer.type === 'alternate') fitAltCapacity(term);
  });
}
