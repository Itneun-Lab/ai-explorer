import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../stores/settingsStore.svelte', () => ({
  settingsStore: { terminalFontFamily: '', terminalLineHeight: 1.0 },
}));

import { settingsStore } from '../stores/settingsStore.svelte';
import { cellSize, paneCellDimensions, resetCellCache, SLOT_FRAME } from './measure';

/** A canvas whose 'W' is `w` wide and `h` tall (ascent + descent) per family. */
function fakeCanvas(byFamily: Record<string, { w: number; h: number }>, webgl2 = true): void {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (kind: string) {
    if (kind === 'webgl2') return webgl2 ? ({ getExtension: () => null } as unknown as WebGL2RenderingContext) : null;
    let font = '10px sans-serif';
    return {
      // Like a real canvas: a value the font syntax refuses is ignored.
      set font(v: string) { if (!v.includes(';')) font = v; },
      get font() { return font; },
      measureText(text: string) {
        const fam = Object.keys(byFamily).find((f) => font.includes(f)) ?? 'Consolas';
        const m = byFamily[fam]!;
        return { width: m.w * text.length, fontBoundingBoxAscent: m.h * 0.8, fontBoundingBoxDescent: m.h * 0.2 };
      },
    } as unknown as CanvasRenderingContext2D;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext);
}

/** A pane with a 1px border and a 34px tab strip, like `.pane`. */
function pane(width: number, height: number): HTMLElement {
  const el = document.createElement('div');
  el.style.border = '1px solid #2c2c2c';
  el.getBoundingClientRect = () => ({ width, height } as DOMRect);
  const row = document.createElement('div');
  row.className = 'tab-row';
  row.getBoundingClientRect = () => ({ height: 34 } as DOMRect);
  el.appendChild(row);
  return el;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetCellCache();
  settingsStore.terminalFontFamily = '';
  settingsStore.terminalLineHeight = 1.0;
});

describe('cellSize', () => {
  it('is xterm\'s GPU cell: width floored, height rounded up, to device pixels', () => {
    fakeCanvas({ Consolas: { w: 7.69, h: 16.3 } });
    expect(cellSize('Consolas, "Courier New", monospace', 1.0)).toEqual({ w: 7, h: 17 });
  });

  it('applies the line height to the rounded height, as xterm does', () => {
    fakeCanvas({ Consolas: { w: 7.69, h: 16.3 }, D2Coding: { w: 8.4, h: 18.2 } });
    expect(cellSize('Consolas, "Courier New", monospace', 1.2).h).toBe(20);
    expect(cellSize('D2Coding', 1.0)).toEqual({ w: 8, h: 19 });
  });

  it('without WebGL2 (DOM renderer) the width keeps its fraction', () => {
    fakeCanvas({ Consolas: { w: 7.69, h: 16.3 } }, false);
    expect(cellSize('Consolas, "Courier New", monospace', 1.0).w).toBeCloseTo(7.69, 5);
  });

  it('rounds to the screen scale\'s device pixels', () => {
    fakeCanvas({ Consolas: { w: 7.69, h: 16.3 } });
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(1.25);
    // floor(7.69 × 1.25) = 9 device px; ceil(16.3 × 1.25) = 21
    expect(cellSize('Consolas, "Courier New", monospace', 1.0)).toEqual({ w: 9 / 1.25, h: 21 / 1.25 });
  });

  it('a family the font syntax refuses measures as the canvas default, as xterm does (it measures the same way)', () => {
    fakeCanvas({ Consolas: { w: 7.69, h: 16.3 }, 'sans-serif': { w: 5.5, h: 11.5 } });
    expect(cellSize('D2Coding;', 1.0).h).toBe(12);
  });

  it('without a canvas, a cell close to the default font', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const c = cellSize('Some Font', 1.0);
    expect(c.w).toBeCloseTo(7.7, 5);
    expect(c.h).toBe(17);
  });
});

describe('paneCellDimensions', () => {
  it('counts what FitAddon will: inside the border, less the tab strip and the 14px scrollbar', () => {
    fakeCanvas({ Consolas: { w: 7.69, h: 16.3 } });
    // 2 border + 14 scrollbar + 80 × 7; 2 border + 34 strip + 23 × 17
    expect(paneCellDimensions(pane(576, 427))).toEqual({ cols: 80, rows: 23 });
    expect(paneCellDimensions(pane(575.6, 426.6))).toEqual({ cols: 79, rows: 22 });
  });

  it('counts fewer rows for a taller line height (the CLI must not draw for rows that do not fit)', () => {
    fakeCanvas({ Consolas: { w: 7.69, h: 16.3 } });
    const el = pane(576, 427);
    settingsStore.terminalLineHeight = 1.2;
    expect(paneCellDimensions(el)).toEqual({ cols: 80, rows: 19 });
  });

  it('a lone slot\'s room: its header and border are given, not read (a hidden strip measures 0)', () => {
    fakeCanvas({ Consolas: { w: 7.69, h: 16.3 } });
    const screens = document.createElement('div');
    screens.getBoundingClientRect = () => ({ width: 576, height: 418 } as DOMRect);
    const hidden = document.createElement('div');
    hidden.className = 'tab-row';
    hidden.getBoundingClientRect = () => ({ height: 0 } as DOMRect);
    screens.appendChild(hidden);
    // 2 border + 25 header + 23 × 17 = 418
    expect(paneCellDimensions(screens, SLOT_FRAME)).toEqual({ cols: 80, rows: 23 });
    // read from the element, the hidden strip counts as the usual 34px
    expect(paneCellDimensions(screens).rows).toBe(22);
  });

  it('a pane that takes no room answers the fallback size', () => {
    expect(paneCellDimensions(pane(0, 0))).toEqual({ cols: 100, rows: 28 });
  });
});
