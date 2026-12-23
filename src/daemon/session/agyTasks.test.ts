import { describe, expect, it } from 'vitest';
import { AgyTaskTracker } from './agyTasks.js';

const E = '\x1b';
// The two footer shapes seen in the session logs (raw).
const footer = (n: number): string => `auto${E}[38;5;8m · Gemini 3 Neon · medium · ${n} task(s) · /tasks${E}[?25l${E}[m\r\n`;
const FOOTER_0 = `auto${E}[38;5;8m · Gemini 3 Neon · medium${E}[?25l${E}[m\r\n`;
const OLD_FOOTER_0 = `                          Gemini 3 Argon · medium${E}[40;1H`;

describe('AgyTaskTracker', () => {
  it('reads the count from the footer and 0 from a footer without it', () => {
    const t = new AgyTaskTracker();
    expect(t.get('a')).toBe(0);
    t.note('a', footer(1), 1000);
    expect(t.get('a')).toBe(1);
    t.note('a', `${E}[1;1H${footer(2)}`, 5000);
    expect(t.get('a')).toBe(2);
    t.note('a', FOOTER_0, 9000);
    expect(t.get('a')).toBe(0);
    t.note('a', footer(1), 13_000);
    t.note('a', OLD_FOOTER_0, 17_000);
    expect(t.get('a')).toBe(0);
  });

  it('the last footer in a chunk wins', () => {
    const t = new AgyTaskTracker();
    t.note('a', `${footer(1)}…\r\n${FOOTER_0}`, 1000);
    expect(t.get('a')).toBe(0);
    t.note('a', `${FOOTER_0}\r\n${footer(1)}`, 9000);
    expect(t.get('a')).toBe(1);
  });

  it('reads a footer split across chunks that follow at once, in two or three pieces', () => {
    const t = new AgyTaskTracker();
    t.note('a', `auto${E}[0m · Gemini 3 Neon · medium · 1 ta`, 1000);
    t.note('a', `sk(s) · /tasks${E}[?25l`, 1100);
    expect(t.get('a')).toBe(1);
    const u = new AgyTaskTracker();
    u.note('b', `auto${E}[0m · Gemini 3 Neon · medium · 2 ta`, 1000);
    u.note('b', 'sk', 1100);
    u.note('b', `(s) · /tasks${E}[?25l`, 1200);
    expect(u.get('b')).toBe(2);
  });

  it('a command’s output or an answer does not set or clear the count', () => {
    const t = new AgyTaskTracker();
    t.note('a', 'Completed 2 task(s) successfully.\r\n', 1000);
    t.note('a', `${E}[32m1 task(s) skipped${E}[0m\r\n`, 5000);
    expect(t.get('a')).toBe(0);
    t.note('a', footer(1), 9000);
    t.note('a', `priority · high${E}[0m and Severity · low${E}[0m\r\n`, 13_000);
    t.note('a', '⣯ Running command...', 17_000);
    expect(t.get('a')).toBe(1);
  });

  it('tabs are apart; forget drops one', () => {
    const t = new AgyTaskTracker();
    t.note('a', footer(1), 1000);
    expect(t.get('b')).toBe(0);
    t.forget('a');
    expect(t.get('a')).toBe(0);
  });
});
