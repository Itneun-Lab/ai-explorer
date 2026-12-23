import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/**
 * Which ConPTY a tab runs on.
 *
 * Windows' inbox ConPTY re-renders the console buffer into VT and diffs it
 * against what it believes the terminal shows. That belief can drift: with
 * claude's input pinned to the bottom row, the line where the input wrapped
 * to a second row came out as a bare cursor move with no scroll, so the
 * second row was never drawn and the cursor sat on top of the first
 * (2026-11-13). node-pty ships a newer ConPTY (conpty.dll + OpenConsole.exe
 * from Windows Terminal) that passes the program's VT through instead; AI
 * CLI tabs use it when present (SessionManager picks per tool).
 * AIE_CONPTY=os forces the inbox one everywhere.
 */
export function bundledConptyDll(): string | null {
  if (process.platform !== 'win32' || process.env['AIE_CONPTY'] === 'os') return null;
  try {
    const pkg = createRequire(import.meta.url).resolve('node-pty/package.json');
    // node-pty loads it from next to its own .node files, which live in
    // app.asar.unpacked in the packaged app.
    const dll = join(dirname(pkg), 'build', 'Release', 'conpty', 'conpty.dll')
      .replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    return existsSync(dll) ? dll : null;
  } catch {
    return null;
  }
}

/** xterm.js's own DA1 answer ("VT100 with advanced video"). */
export const DA1_REPLY = '\x1b[?1;2c';
const DA1_QUERY = '\x1b[c';

/**
 * The bundled ConPTY asks the terminal for its attributes (DA1) when it
 * starts and holds all output for ~3s until it gets an answer. A tab can
 * start with no screen attached (restored or background tabs), so the
 * daemon answers that first query itself and drops it from the stream —
 * otherwise xterm would answer too, and the late duplicate would reach the
 * program as typed input.
 */
export class FirstDa1Answerer {
  private pending = true;
  private seen = 0;

  constructor(private readonly reply: (data: string) => void) {}

  filter(data: string): string {
    if (!this.pending) return data;
    const i = data.indexOf(DA1_QUERY);
    if (i >= 0) {
      this.pending = false;
      this.reply(DA1_REPLY);
      return data.slice(0, i) + data.slice(i + DA1_QUERY.length);
    }
    // It comes in the first few bytes; stop looking once real output flows.
    this.seen += data.length;
    if (this.seen > 4096) this.pending = false;
    return data;
  }
}
