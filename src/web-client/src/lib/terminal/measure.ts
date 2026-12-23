/**
 * Pixel → cell conversion for sizing PTYs against pane containers.
 *
 * This is the cold-spawn size: once xterm is mounted, Pane.svelte prefers
 * `inst?.proposeDimensions()` (FitAddon on the live terminal). It does the
 * same sums so the size a tab starts at is the size it keeps: a tab that
 * started taller than it ended had the CLI draw its first screen for rows
 * that were then cut, leaving the text pushed down in a 4칸 group after a
 * restart, and a wider start reflowed every line once.
 *
 * - The cell is xterm's (GPU renderer): `${size}px ${family}` measured on a
 *   canvas, the width floored and the height rounded up to device pixels,
 *   then the line height applied (terminalCell). The old fixed 7.7×17 cell
 *   was the fractional width; the GPU cell is a whole number of pixels, so a
 *   default 4칸 slot started 5 columns short and a line too tall.
 *   Without WebGL2 a terminal draws with the DOM renderer, whose cell keeps
 *   the fractional width, so that width is used instead.
 * - The room is the pane inside its border, less the tab strip, and less
 *   xterm's scrollbar (14px), which FitAddon takes off the width.
 *
 * The pane element passes through here because we measure from `.pane` minus
 * its `.tab-row` strip; both TabBar (spawn-time) and Pane (resize observer)
 * need identical math so the PTY size right after spawn matches the size we'd
 * push on a subsequent resize.
 */

import { settingsStore } from '../stores/settingsStore.svelte';
import { clampLineHeight, DEFAULT_TERMINAL_FONT_SIZE, normalizeFontFamily } from './appearance';
import { terminalCell } from './lastScreen';

/** xterm's scrollbar width (ViewportConstants.DEFAULT_SCROLL_BAR_WIDTH),
 *  which FitAddon.proposeDimensions takes off the width. */
const SCROLLBAR_W = 14;

let measured: { key: string; w: number; h: number } | null = null;
let gpu: boolean | null = null;

/** WebGL2 here at all (TerminalInstance's GPU renderer needs it). */
function hasWebgl2(): boolean {
  if (gpu === null) {
    try {
      const gl = document.createElement('canvas').getContext('webgl2');
      gpu = !!gl;
      // Give the context back at once: tabs share a small number of them (gpuPool).
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    } catch { gpu = false; }
  }
  return gpu;
}

/** xterm's cell for `family` at `lineHeight` (the terminal's font size is
 *  always the default). Measured once per font, line height and screen scale. */
export function cellSize(family: string, lineHeight: number): { w: number; h: number } {
  // The screen scale is in the key: a window moved to another monitor
  // measures again (xterm rounds the cell to device pixels).
  // Fonts still loading measure as a fallback font: measure again once loaded.
  const key = `${family}\n${lineHeight}\n${window.devicePixelRatio || 1}\n${document.fonts?.status ?? ''}`;
  if (measured?.key !== key) {
    const c = terminalCell(family, DEFAULT_TERMINAL_FONT_SIZE, lineHeight);
    // terminalCell floors the width to device pixels as the GPU renderer does;
    // `spacing` is what that took off (≤ 0), the DOM renderer keeps it.
    const w = hasWebgl2() ? c.w : c.w - c.spacing;
    measured = { key, w: w > 0 ? w : 7, h: c.h > 0 ? c.h : 17 };
  }
  return { w: measured.w, h: measured.h };
}

/** Forget what was measured (tests). */
export function resetCellCache(): void { measured = null; gpu = null; }

function currentCell(): { w: number; h: number } {
  return cellSize(normalizeFontFamily(settingsStore.terminalFontFamily), clampLineHeight(settingsStore.terminalLineHeight));
}
const MIN_COLS = 40;
const MIN_ROWS = 15;
const FALLBACK = { cols: 100, rows: 28 };

function px(v: string): number {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

/** A 세로탭 slot's frame (GroupSlot.svelte: `.slot` 1px border, `.slot-head`
 *  24px + 1px line), for sizing a tab whose slot is not on screen yet. */
export const SLOT_FRAME = { strip: 25, border: 1 } as const;

/**
 * Cols × rows a terminal in `paneEl` gets. `frame` is for an element that is
 * only the room a slot will take (a lone 미배치 tab's screen): its header and
 * border are given instead of read from the element.
 */
export function paneCellDimensions(
  paneEl: HTMLElement | null | undefined,
  frame?: { strip: number; border: number },
): { cols: number; rows: number } {
  if (!paneEl) return { ...FALLBACK };
  const rect = paneEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return { ...FALLBACK };
  let strip: number, bx: number, by: number;
  if (frame) {
    strip = frame.strip; bx = by = frame.border * 2;
  } else {
    // A strip on a hidden screen measures 0: count the usual one instead.
    const h = (paneEl.querySelector('.tab-row') as HTMLElement | null)?.getBoundingClientRect().height ?? 0;
    strip = h > 0 ? h : 34;
    const st = getComputedStyle(paneEl);
    bx = px(st.borderLeftWidth) + px(st.borderRightWidth);
    by = px(st.borderTopWidth) + px(st.borderBottomWidth);
  }
  // FitAddon reads the terminal box's size as whole pixels (parseInt).
  const roomW = Math.floor(rect.width - bx) - SCROLLBAR_W;
  const roomH = Math.floor(rect.height - by - strip);
  const cell = currentCell();
  const cols = Math.max(MIN_COLS, Math.floor(roomW / cell.w));
  const rows = Math.max(MIN_ROWS, Math.floor(roomH / cell.h));
  return { cols, rows };
}

/** False for an element that takes no room on screen (display:none: a group
 *  screen not shown, a pane behind a maximized one). Such an element measures
 *  0×0, and paneCellDimensions answers that with its fallback size, which is
 *  right for a terminal about to spawn but wrong to push to a running PTY:
 *  the CLI redraws for it while hidden, and that output lights the tab's
 *  new-output dot. */
export function takesRoom(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

export function paneDimensionsById(paneId: string): { cols: number; rows: number } {
  const el = document.querySelector(`[data-pane-id="${paneId}"]`) as HTMLElement | null;
  return paneCellDimensions(el);
}
