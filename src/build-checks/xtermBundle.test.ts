/**
 * Terminal replay checks: xterm as it ships, fed with scripts that stand in
 * for what the AI CLIs send (terminalScripts.ts).
 *
 * xterm is bundled and minified with each screen's own vite config. The unit
 * tests run the untouched package, and dev builds are not minified, so a
 * minifier that breaks xterm shows up only in the installed app.
 *
 * 3.5.69: vite's default target (es2020) made esbuild lower `r||={}` in
 * xterm 6's requestMode and drop the `let r` with it. The first DECRQM
 * (`CSI ? … $ p`; codex and agy send one at start-up) threw "… is not defined",
 * xterm stopped parsing, and those tabs stayed blank. The two start-up
 * scripts hold that query.
 *
 * For every script and each build (and the package itself) the screen must
 * be the same
 *  - when each step is written whole, one character at a time, and cut in
 *    the middle of escape sequences;
 *  - straight into xterm and through the filters TerminalInstance puts in
 *    front of it (CSI 3J stripper, CursorGuard);
 *  - as the untouched package shows it (the shipped builds only);
 * and the lines written out by hand in each script must be on the screen.
 * A write that never finishes (parser exception) is reported with the
 * script, the step and the escape sequence (xtermHarness.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SCRIPTS, type Script } from './terminalScripts.js';
import {
  describeDiff, play, referenceXterm, setUpHarness, shippedXterm, snapshot, tearDownHarness,
  type FeedMode, type Pipe, type Snapshot, type Term, type TermCtor,
} from './xtermHarness.js';
import { fitAltCapacity, type AltScreenTerm } from '../shared/altScreenCapacity.js';

const BUILDS = ['web-client', 'remote-client'];
const MODES: FeedMode[] = ['whole', 'chars', 'split'];
const PIPES: Pipe[] = ['raw', 'guarded'];

const ctors = new Map<string, TermCtor>();
const references = new Map<string, Snapshot>();

beforeAll(async () => {
  setUpHarness();
  const [reference, ...built] = await Promise.all([referenceXterm(), ...BUILDS.map(shippedXterm)]);
  ctors.set('reference', reference!);
  BUILDS.forEach((name, i) => ctors.set(name, built[i]!));
}, 30_000);
afterAll(tearDownHarness);

/** The untouched package's screen for a script (whole writes). */
async function expected(script: Script, pipe: Pipe): Promise<Snapshot> {
  const key = `${script.name}/${pipe}`;
  let shot = references.get(key);
  if (!shot) {
    shot = snapshot(await play(ctors.get('reference')!, 'reference', script, 'whole', pipe));
    references.set(key, shot);
  }
  return shot;
}

const rgbKey = (rgb: number, kind: 'fg' | 'bg'): RegExp => new RegExp(`(?:^|/)${kind}50331648\\.${rgb}/`);

/** Checks of the hand-written expectations of `script` against `shot`. */
function literalProblems(script: Script, shot: Snapshot, pipe: Pipe): string[] {
  const e = script.expect;
  const out: string[] = [];
  const row = (y: number): string => (shot.lines[shot.baseY + y] ?? '').replace(/^↩/, '');
  const runAt = (y: number, x: number): string => {
    const hit = (shot.attrs[shot.baseY + y] ?? '').split(' ').find((r) => {
      const [range] = r.split(':');
      const [a, b] = (range ?? '').split('-').map(Number);
      return a !== undefined && b !== undefined && x >= a && x <= b;
    });
    return hit?.slice(hit.indexOf(':') + 1) ?? '';
  };
  for (const [y, text] of Object.entries(e.rows ?? {})) {
    if (row(Number(y)) !== text) out.push(`row ${y}: want ${JSON.stringify(text)}, got ${JSON.stringify(row(Number(y)))}`);
  }
  const all = shot.lines.map((l) => l.replace(/^↩/, ''));
  for (const t of [...(e.somewhere ?? []), ...(pipe === 'guarded' ? e.somewhereGuarded ?? [] : [])]) {
    if (!all.includes(t)) out.push(`no line ${JSON.stringify(t)} anywhere in the buffer`);
  }
  if (pipe === 'raw') {
    for (const t of e.goneRaw ?? []) if (all.includes(t)) out.push(`line ${JSON.stringify(t)} should be gone`);
  }
  for (const t of e.never ?? []) {
    const line = all.find((l) => l.includes(t));
    if (line !== undefined) out.push(`${JSON.stringify(t)} leaked into the text: ${JSON.stringify(line)}`);
  }
  const replies = shot.replies.join('');
  for (const r of e.replies ?? []) if (!replies.includes(r)) out.push(`no reply ${JSON.stringify(r)}; got ${JSON.stringify(replies)}`);
  if (e.titles && JSON.stringify(shot.title) !== JSON.stringify(e.titles)) out.push(`titles ${JSON.stringify(shot.title)}, want ${JSON.stringify(e.titles)}`);
  if (e.type && shot.type !== e.type) out.push(`buffer is ${shot.type}, want ${e.type}`);
  if (e.cursor && JSON.stringify(shot.cursor) !== JSON.stringify(e.cursor)) out.push(`cursor ${JSON.stringify(shot.cursor)}, want ${JSON.stringify(e.cursor)}`);
  if (e.cursorVisible !== undefined && shot.cursorHidden !== !e.cursorVisible) out.push(`cursor hidden is ${shot.cursorHidden}, want ${!e.cursorVisible}`);
  for (const [y, x, rgb] of e.fg ?? []) if (!rgbKey(rgb, 'fg').test(runAt(y, x))) out.push(`cell ${y},${x}: foreground is not #${rgb.toString(16)} (${runAt(y, x) || 'default'})`);
  for (const [y, x, rgb] of e.bg ?? []) if (!rgbKey(rgb, 'bg').test(runAt(y, x))) out.push(`cell ${y},${x}: background is not #${rgb.toString(16)} (${runAt(y, x) || 'default'})`);
  for (const [y, x, uri] of e.links ?? []) {
    const links = (shot.links[shot.baseY + y] ?? '').split(' ');
    if (!links.includes(`${x}=${uri}`)) out.push(`cell ${y},${x}: no link ${uri}`);
  }
  if (e.blinkGuarded !== undefined && pipe === 'guarded' && shot.blink !== e.blinkGuarded) out.push(`cursorBlink is ${shot.blink}, want ${e.blinkGuarded}`);
  return out;
}

describe.each(['reference', ...BUILDS])('terminal replay in %s', (name) => {
  it.each(SCRIPTS.map((s) => [s.name, s] as const))('%s', async (_n, script) => {
    const problems: string[] = [];
    for (const pipe of PIPES) {
      const want = await expected(script, pipe);
      for (const mode of MODES) {
        const label = `${name} / ${script.name} / feed ${mode} / ${pipe}`;
        let got: Snapshot;
        try {
          got = snapshot(await play(ctors.get(name)!, name, script, mode, pipe));
        } catch (e) {
          problems.push((e as Error).message);
          // Same failure in the other feeds would only repeat it.
          if (mode === 'whole') break;
          continue;
        }
        for (const p of literalProblems(script, got, pipe)) problems.push(`${label}: ${p}`);
        const diff = describeDiff(got, want);
        if (diff) problems.push(`${label}: screen differs from ${name === 'reference' ? 'the same script written whole' : 'the untouched package'}\n${diff}`);
      }
    }
    if (problems.length > 0) throw new Error(`\n${problems.join('\n')}`);
  }, 60_000);
});

// The desktop tab, the closed tab's picture and the remote screen reach into
// xterm's internals to keep the alternate screen without scrollback
// (src/shared/altScreenCapacity.ts). Every minified build must still have
// them, or a full-screen CLI replayed at a smaller size is drawn rotated again.
describe.each(['reference', ...BUILDS])('alternate screen capacity in %s', (name) => {
  it('a tab replayed at its old, smaller size keeps its rows in order', async () => {
    const Ctor = ctors.get(name)!;
    const term = new Ctor({
      cols: 80, rows: 24, allowProposedApi: true, windowsPty: { backend: 'conpty', buildNumber: 26100 },
    }) as Term & AltScreenTerm & { dispose(): void };
    let fitted = 0;
    term.buffer.onBufferChange((b) => { if (b.type === 'alternate' && fitAltCapacity(term)) fitted++; });
    const write = (s: string): Promise<void> => new Promise((done) => term.write(s, done));
    const row = (y: number): string => term.buffer.active.getLine(term.buffer.active.baseY + y)?.translateToString(true) ?? '';
    term.resize(120, 30);
    term.resize(83, 23);
    await write('\x1b[?1049h' + Array.from({ length: 40 }, (_, i) => String(i + 1)).join('\r\n'));
    expect(fitted).toBe(1);
    expect(term.buffer.active.baseY).toBe(0);
    term.resize(83, 49);
    await write('');
    expect(term.buffer.active.baseY).toBe(0);
    expect([row(0), row(22), row(48)]).toEqual(['18', '40', '']);
    term.dispose();
  });
});
