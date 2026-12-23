import { Terminal } from '@xterm/xterm';
import { HttpClient } from '../api/httpClient';
import type { ScreenStep } from '../api/types';
import { getWindowsBuild } from './platformInfo';
import { keepAltScreenWithoutScrollback } from '../../../../shared/altScreenCapacity';

/**
 * A closed tab's last screen as plain text, for the faint picture 세로탭 그룹
 * draws behind "다시 열기" so you can tell what the tab was doing. The daemon
 * sends the end of the tab's log as size/output steps; they are replayed
 * here into a scratch terminal that is never shown, and only the text of
 * its screen is kept.
 */

type Size = { cols: number; rows: number };
const isSize = (s: ScreenStep): s is Size => 'cols' in s;

/** When rows grow (logs often end in resizes), xterm pulls lines back from
 *  scrollback the way the real tab did — so the scratch terminal keeps some. */
const SCRATCH_SCROLLBACK = 1000;

/** The screen `steps` leave behind, one string per row. Output before the
 *  first size was written at an unknown size: `fallback` is used for it. */
export async function renderScreen(steps: readonly ScreenStep[], fallback: Size): Promise<string[]> {
  const start = steps[0] && isSize(steps[0]) ? steps[0] : fallback;
  const term = new Terminal({
    cols: Math.max(2, start.cols),
    rows: Math.max(1, start.rows),
    scrollback: SCRATCH_SCROLLBACK,
    // Same line-wrap handling as the real tab (TerminalInstance).
    ...(getWindowsBuild() !== null
      ? { windowsPty: { backend: 'conpty' as const, buildNumber: getWindowsBuild()! } }
      : {}),
  });
  keepAltScreenWithoutScrollback(term);
  try {
    for (const s of steps) {
      // write() is queued, resize() is not: each write is awaited first.
      if (isSize(s)) {
        if (s.cols !== term.cols || s.rows !== term.rows) term.resize(Math.max(2, s.cols), Math.max(1, s.rows));
      } else {
        await new Promise<void>((done) => term.write(s.data, done));
      }
    }
    const buf = term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < term.rows; i++) lines.push(buf.getLine(buf.baseY + i)?.translateToString(true) ?? '');
    return lines;
  } finally {
    term.dispose();
  }
}

/** The rows to draw in a slot `rows` high: trailing blank rows go first (as
 *  when a terminal shrinks), then the oldest rows, so the latest stay. */
export function fitLines(lines: readonly string[], rows: number): string[] {
  let end = lines.length;
  while (end > 0 && !lines[end - 1]!.trim()) end--;
  const used = lines.slice(0, end);
  const n = Math.max(1, Math.floor(rows));
  return used.length > n ? used.slice(used.length - n) : used;
}

/**
 * xterm's cell size for a font, so the picture lines up with the terminal
 * it replaces: xterm rounds the glyph width DOWN to whole device pixels
 * (Consolas 14px: 7.7 → 7) and draws each glyph in its cell, so plain text
 * would run ~10 % wider. Same arithmetic as xterm's renderer dimensions;
 * `spacing` is the letter-spacing that turns the font's advance into it.
 */
export function terminalCell(family: string, size: number, lineHeight: number): { w: number; h: number; spacing: number } {
  const dpr = window.devicePixelRatio || 1;
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return { w: size * 0.55, h: Math.round(size * 1.2 * lineHeight), spacing: 0 };
  ctx.font = `${size}px ${family}`;
  const charW = ctx.measureText('W'.repeat(32)).width / 32;
  const m = ctx.measureText('W');
  const charH = m.fontBoundingBoxAscent + m.fontBoundingBoxDescent || size * 1.2;
  const w = Math.floor(charW * dpr) / dpr;
  const h = Math.floor(Math.ceil(charH * dpr) * lineHeight) / dpr;
  return { w, h, spacing: w - charW };
}

// Successes only: a log that could not be read (drive gone) is tried again.
const cache = new Map<string, string[]>();
const pending = new Map<string, Promise<string[] | null>>();
const MAX_CACHED = 40;

export function cachedLastScreen(sid: string): string[] | null {
  return cache.get(sid) ?? null;
}

/** `sid`'s last screen, or null when there is nothing to show (no log left,
 *  or it never printed anything visible). */
export function loadLastScreen(sid: string, fallback: Size, client = new HttpClient()): Promise<string[] | null> {
  const hit = cache.get(sid);
  if (hit) return Promise.resolve(hit);
  const running = pending.get(sid);
  if (running) return running;
  const p = (async () => {
    const steps = await client.getLastScreen(sid);
    if (!steps.some((s) => !isSize(s))) return null;
    const lines = await renderScreen(steps, fallback);
    if (!lines.some((l) => l.trim())) return null;
    cache.set(sid, lines);
    if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
    return lines;
  })().finally(() => pending.delete(sid));
  pending.set(sid, p);
  return p;
}
