import { describe, expect, it } from 'vitest';
import { CursorGuard, steadyStyle } from './cursorGuard';

const ESC = String.fromCharCode(27);
const SHOW = `${ESC}[?25h`;
const HIDE = `${ESC}[?25l`;
const SYNC_END = `${ESC}[?2026l`;

function harness(blink = false, holdMs = 40) {
  const timers: { id: number; fn: () => void; ms: number }[] = [];
  let nextId = 1;
  const emitted: string[] = [];
  const g = new CursorGuard({
    blinkAllowed: () => blink,
    emit: (t) => emitted.push(t),
    holdMs,
    schedule: (fn, ms) => { const id = nextId++; timers.push({ id, fn, ms }); return id; },
    cancel: (h) => { const i = timers.findIndex((t) => t.id === h); if (i >= 0) timers.splice(i, 1); },
  });
  const fire = (): void => { const t = timers.shift(); t?.fn(); };
  return { g, emitted, timers, fire };
}

describe('CursorGuard — show-cursor hold-back', () => {
  it('withholds a trailing show tail and emits it (blink-neutralized) once output settles', () => {
    const { g, emitted, timers, fire } = harness();
    // codex frame A: particles … show, DECSCUSR 0, sync end
    const out = g.push(`${HIDE}${ESC}[26;2Hx${SHOW}${ESC}[0 q${SYNC_END}`);
    expect(out).toBe(`${HIDE}${ESC}[26;2Hx`);
    expect(emitted).toEqual([]);
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(40);
    fire();
    expect(emitted).toEqual([`${SHOW}${ESC}[2 q${SYNC_END}`]);
  });

  it('drops the withheld show when the next chunk hides the cursor again (the flicker case)', () => {
    const { g, emitted, timers, fire } = harness();
    g.push(`A${SHOW}${ESC}[0 q`);
    // frame B 15ms later: hide, move cursor home, show
    const out = g.push(`${HIDE}${ESC}[26;3H${SHOW}`);
    // frame A's show never reached xterm (its cursor shape did: that is state)
    expect(out).toBe(`${ESC}[2 q${HIDE}${ESC}[26;3H`);
    expect(timers).toHaveLength(1);              // only frame B's tail is pending
    fire();
    expect(emitted).toEqual([SHOW]);
  });

  // ConPTY ends the repaint that follows leaving the alternate screen with
  // `show, ESC[?1049l` and starts its next chunk with a hide. The tail is
  // "show + control-only", so it was withheld and then dropped whole — the
  // screen switch with it, leaving xterm on the alternate buffer for good
  // (no scrollback, scrollbar hidden). Only the show (and the sync end, which
  // merely coalesces two frames) may be dropped; mode switches must survive.
  it('a dropped tail still delivers the alternate-screen switch it carried', () => {
    const { g } = harness();
    const first = g.push(`x${ESC}[?25l${ESC}[4;1H${SHOW}${ESC}[?1049l`);
    expect(first).toBe(`x${ESC}[?25l${ESC}[4;1H`);
    const out = g.push(`${HIDE}${ESC}[1;1Hrepaint`);
    expect(out).toBe(`${ESC}[?1049l${HIDE}${ESC}[1;1Hrepaint`);
  });

  it('a dropped tail still delivers other private-mode switches, but not the show or the sync end', () => {
    const { g } = harness();
    g.push(`a${SHOW}${ESC}[?2004l${SYNC_END}`);
    const out = g.push(`${HIDE}b`);
    expect(out).toBe(`${ESC}[?2004l${HIDE}b`);
  });

  it('prepends the withheld show when the continuation never hides the cursor', () => {
    const { g, emitted, fire } = harness();
    g.push(`prompt> ${SHOW}`);
    const out = g.push('typed');
    expect(out).toBe(`${SHOW}typed`);
    fire();
    expect(emitted).toEqual([]);
  });

  it('does not withhold a show that is followed by printable text', () => {
    const { g, timers } = harness();
    const out = g.push(`${SHOW}hello`);
    expect(out).toBe(`${SHOW}hello`);
    expect(timers).toHaveLength(0);
  });

  it('reassembles a show sequence split across chunks before deciding', () => {
    const { g, timers, fire, emitted } = harness();
    expect(g.push(`body${ESC}[?25`)).toBe('body');   // partial CSI carried
    expect(g.push('h')).toBe('');                     // completes → withheld
    expect(timers).toHaveLength(1);
    fire();
    expect(emitted).toEqual([SHOW]);
  });

  it('flush() returns the withheld tail and cancels the timer', () => {
    const { g, timers, emitted, fire } = harness();
    g.push(`x${SHOW}`);
    expect(g.flush()).toBe(SHOW);
    expect(timers).toHaveLength(0);
    fire();
    expect(emitted).toEqual([]);
  });

  it('dispose() cancels the timer and never emits', () => {
    const { g, timers, emitted, fire } = harness();
    g.push(`x${SHOW}`);
    g.dispose();
    expect(timers).toHaveLength(0);
    fire();
    expect(emitted).toEqual([]);
  });
});

describe('CursorGuard — control-only tail check stays linear', () => {
  // `ESC ( B` (ncurses' charset reset) matched two alternatives and an OSC
  // body could swallow the next OSC, so a run of them followed by text made
  // the check backtrack 2^n ways: 24 took ~0.2–0.3s, 30 froze the app.
  const ST = `${ESC}\\`;
  const runs: Array<[string, string]> = [
    ['ESC ( B', `${ESC}(B`],
    ['OSC title (ST)', `${ESC}]0;title${ST}`],
    ['OSC link (BEL)', `${ESC}]8;;http://x\x07`],
    ['mixed', `${ESC}(B${ESC}]0;t${ST}${ESC}[0m`],
  ];
  for (const [name, unit] of runs) {
    it(`${name} ×40 then text is handled instantly and not withheld`, () => {
      const { g, timers } = harness(true);
      const input = `${SHOW}${unit.repeat(40)}text`;
      const t = performance.now();
      const out = g.push(input);
      expect(performance.now() - t).toBeLessThan(50);
      expect(out).toBe(input);
      expect(timers).toHaveLength(0);
    });

    it(`${name} ×40 with nothing after still counts as a control-only tail`, () => {
      const { g, timers } = harness(true);
      const out = g.push(`x${SHOW}${unit.repeat(40)}`);
      expect(out).toBe('x');
      expect(timers).toHaveLength(1);
    });
  }
});

describe('CursorGuard — DECSCUSR blink authority', () => {
  it('rewrites blinking styles to steady twins when blink is off, preserving shape', () => {
    const { g } = harness(false);
    const inp = `${ESC}[0 q${ESC}[1 q${ESC}[2 q${ESC}[3 q${ESC}[4 q${ESC}[5 q${ESC}[6 q${ESC}[ qtext`;
    expect(g.push(inp)).toBe(`${ESC}[2 q${ESC}[2 q${ESC}[2 q${ESC}[4 q${ESC}[4 q${ESC}[6 q${ESC}[6 q${ESC}[2 qtext`);
  });

  it('passes DECSCUSR through untouched when the user allows blinking', () => {
    const { g } = harness(true);
    expect(g.push(`${ESC}[0 q${ESC}[5 qtext`)).toBe(`${ESC}[0 q${ESC}[5 qtext`);
  });

  it('steadyStyle mapping', () => {
    expect(steadyStyle('')).toBe(2);
    expect(steadyStyle('0')).toBe(2);
    expect(steadyStyle('1')).toBe(2);
    expect(steadyStyle('2')).toBe(2);
    expect(steadyStyle('3')).toBe(4);
    expect(steadyStyle('5')).toBe(6);
    expect(steadyStyle('6')).toBe(6);
  });
});

describe('CursorGuard — show at the settled position passes through', () => {
  // Claude Code spinner frame: hide, redraw the spinner glyph, move the cursor
  // back to the composer, show. ~10 per second while it works.
  const claudeFrame = (glyph: string) => `${HIDE}${ESC}[22;1H${glyph}${ESC}[25;3H${SHOW}`;

  it('does not blank the composer cursor on every claude spinner frame', () => {
    const { g, emitted, timers, fire } = harness();
    // First show has no settled position yet → withheld as before.
    expect(g.push(claudeFrame('·'))).toBe(`${HIDE}${ESC}[22;1H·${ESC}[25;3H`);
    fire();
    expect(emitted).toEqual([SHOW]);
    // Settled at 25;3 — the next frames return to the same cell, so the show
    // goes out in the same write as the hide (cursor never visibly blanks).
    expect(g.push(claudeFrame('✢'))).toBe(claudeFrame('✢'));
    expect(g.push(claudeFrame('*'))).toBe(claudeFrame('*'));
    expect(timers).toHaveLength(0);
  });

  it('still withholds a show at a different position than the settled one', () => {
    const { g, emitted, timers, fire } = harness();
    g.push(`${HIDE}${ESC}[25;3H${SHOW}`);
    fire();
    expect(emitted).toEqual([SHOW]);
    // codex frame A style: cursor left on the status row, then shown.
    expect(g.push(`${HIDE}${ESC}[27;1Hstatus${SHOW}`)).toBe(`${HIDE}${ESC}[27;1Hstatus`);
    expect(timers).toHaveLength(1);
    // frame B returns to the composer → frame A's show dropped, B immediate.
    expect(g.push(`${HIDE}${ESC}[25;3H${SHOW}`)).toBe(`${HIDE}${ESC}[25;3H${SHOW}`);
    expect(timers).toHaveLength(0);
  });

  it('a dropped show does not become the settled position', () => {
    const { g, emitted, timers, fire } = harness();
    g.push(`${HIDE}${ESC}[25;3H${SHOW}`);
    fire();
    g.push(`${HIDE}${ESC}[27;1H${SHOW}`);       // withheld …
    g.push(`${HIDE}${ESC}[25;3H${SHOW}`);       // … and dropped
    expect(g.push(`${HIDE}${ESC}[27;1H${SHOW}`)).toBe(`${HIDE}${ESC}[27;1H`);
    expect(timers).toHaveLength(1);
    expect(emitted).toEqual([SHOW]);
  });
});

describe('CursorGuard — hold-back off (claude tabs)', () => {
  // claude 2.1.x spinner frame: relative moves only, no CUP — the
  // same-position exception can't see that it returns to the composer.
  const FRAME = `${HIDE}${ESC}[2D${ESC}[4B\r${ESC}[7A✻${ESC}[3GNucleating…\r\n\n\n\n\n\n\n${ESC}[2C${ESC}[4A${SHOW}`;

  it('passes a self-contained spinner frame through with its show', () => {
    const timers: unknown[] = [];
    const g = new CursorGuard({
      blinkAllowed: () => true,
      emit: () => { throw new Error('nothing should be withheld'); },
      holdShow: false,
      schedule: (fn) => { timers.push(fn); return fn; },
      cancel: () => {},
    });
    expect(g.push(FRAME)).toBe(FRAME);
    expect(g.push(FRAME)).toBe(FRAME);
    expect(timers).toHaveLength(0);
    expect(g.flush()).toBe('');
  });

  it('still neutralizes blinking DECSCUSR when blink is off', () => {
    const g = new CursorGuard({ blinkAllowed: () => false, emit: () => {}, holdShow: false });
    expect(g.push(`x${SHOW}${ESC}[0 q`)).toBe(`x${SHOW}${ESC}[2 q`);
  });
});

describe('CursorGuard — what a dropped tail still delivers', () => {
  it('cursor moves, colours and the cursor shape, in order', () => {
    const { g } = harness();
    g.push(`a${SHOW}${ESC}[0m${ESC}[5;7H${ESC}[4 q${ESC}(B${SYNC_END}`);
    expect(g.push(`${HIDE}b`)).toBe(`${ESC}[0m${ESC}[5;7H${ESC}[4 q${ESC}(B${HIDE}b`);
  });
});
