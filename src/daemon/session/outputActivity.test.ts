import { describe, expect, it } from 'vitest';
import { OutputActivity, hasVisibleText, isPokeInput } from './outputActivity.js';

describe('hasVisibleText', () => {
  it('ignores escape-only chunks', () => {
    // claude's answer to a mouse move: charset + SI + private-mode resets.
    expect(hasVisibleText('\x1b(B\x0f\x1b[?2004h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h')).toBe(false);
    expect(hasVisibleText('\x1b]0;claude\x07\x1b[?25l\x1b[2;5H\x1b[0m')).toBe(false);
    expect(hasVisibleText('\r\n  \x1b[K')).toBe(false);
    expect(hasVisibleText('')).toBe(false);
  });
  it('sees printed text, including a lone digit or a spinner glyph', () => {
    expect(hasVisibleText('\x1b[3;10H7')).toBe(true);
    expect(hasVisibleText('\x1b[38;5;174m✻\x1b[0m')).toBe(true);
    expect(hasVisibleText('Reply 64 bytes')).toBe(true);
    expect(hasVisibleText('작업 중')).toBe(true);
  });
});

describe('OutputActivity', () => {
  it('turns busy on the third visible chunk within 3 s', () => {
    const a = new OutputActivity();
    a.note('s', 'a', 1000);
    a.note('s', 'b', 2000);
    expect(a.lastBusyAt('s')).toBeNull();
    a.note('s', 'c', 2900);
    expect(a.lastBusyAt('s')).toBe(2900);
    a.note('s', 'd', 3100);
    expect(a.lastBusyAt('s')).toBe(3100);
  });
  it('does not count escape-only chunks or sparse ticks', () => {
    const a = new OutputActivity();
    for (let t = 0; t < 10_000; t += 100) a.note('s', '\x1b[?1003h', t); // mouse-move noise
    expect(a.lastBusyAt('s')).toBeNull();
    for (let t = 0; t < 600_000; t += 60_000) a.note('s', '\x1b[5;3H12', t); // codex minute tick
    expect(a.lastBusyAt('s')).toBeNull();
    a.note('s', 'x', 1_000_000); a.note('s', 'y', 1_002_000); a.note('s', 'z', 1_004_000); // 2 s apart: 3 s window holds 2
    expect(a.lastBusyAt('s')).toBeNull();
  });
  it('does not count a redraw answering a resize, wheel or mouse drag', () => {
    const a = new OutputActivity();
    // resize (screen shown again) → mode reset + full repaint 20–300 ms later
    a.poke('s', 0);
    a.note('s', '\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h', 20);
    a.note('s', '\x1b[H╭─ claude ─╮ 지난 대화', 40);
    a.note('s', '\x1b[20;1H> ', 120);
    a.note('s', '\x1b[25;3H상태줄', 300);
    expect(a.lastBusyAt('s')).toBeNull();
    // a wheel scroll: each notch repaints within ~20 ms
    for (let t = 10_000; t < 11_000; t += 50) { a.poke('s', t); a.note('s', `\x1b[3;1H줄 ${t}`, t + 20); }
    expect(a.lastBusyAt('s')).toBeNull();
  });
  it('still sees work that keeps going after a poke', () => {
    const a = new OutputActivity();
    a.poke('s', 0); // the mouse passes over a working tab
    a.note('s', '✻', 30); // answered within REACTION_MS: ignored
    a.note('s', '✶', 600); a.note('s', '✳', 800); a.note('s', '✢', 1000);
    expect(a.lastBusyAt('s')).toBe(1000);
  });
  it('treats only mouse/focus reports as pokes, not typed keys', () => {
    expect(isPokeInput('\x1b[<35;91;29M')).toBe(true); // move
    expect(isPokeInput('\x1b[<64;31;20M\x1b[<64;31;20M')).toBe(true); // wheel, batched
    expect(isPokeInput('\x1b[<0;5;5M\x1b[<0;5;5m')).toBe(true); // click
    expect(isPokeInput('\x1b[I')).toBe(true); // focus in
    expect(isPokeInput('\x1b[M #!')).toBe(true); // X10 report
    expect(isPokeInput('a')).toBe(false);
    expect(isPokeInput('\r')).toBe(false);
    expect(isPokeInput('\x1b[A')).toBe(false); // arrow key
    expect(isPokeInput('\x1b[200~text\x1b[201~')).toBe(false); // paste
    expect(isPokeInput('')).toBe(false);
  });
  it('keeps tabs apart and forgets ended ones', () => {
    const a = new OutputActivity();
    a.note('a', '1', 0); a.note('b', '2', 10); a.note('a', '3', 20); a.note('b', '4', 30);
    expect(a.lastBusyAt('a')).toBeNull();
    a.note('a', '5', 40);
    expect(a.lastBusyAt('a')).toBe(40);
    expect(a.lastBusyAt('b')).toBeNull();
    a.forget('a');
    expect(a.lastBusyAt('a')).toBeNull();
  });
});
