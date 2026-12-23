/**
 * Terminal appearance normalization — ported from the Electron build's
 * renderer/lib/terminal/terminalConfig.ts + shared/constants.ts so both
 * apps clamp to the same ranges. Values arrive from user-editable settings
 * (and ultimately a hand-editable config.json), so every accessor is
 * defensive: NaN/empty falls back to the defaults xterm was tuned for.
 */
export const DEFAULT_TERMINAL_FONT_FAMILY = 'Consolas, "Courier New", monospace';
export const DEFAULT_TERMINAL_FONT_SIZE = 14;
export const DEFAULT_TERMINAL_LINE_HEIGHT = 1.0;

export const TERMINAL_FONT_SIZE_MIN = 8;
export const TERMINAL_FONT_SIZE_MAX = 32;
export const TERMINAL_LINE_HEIGHT_MIN = 0.8;
export const TERMINAL_LINE_HEIGHT_MAX = 2.0;

export interface TerminalAppearance {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
}

export function clampFontSize(value: number | undefined): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_TERMINAL_FONT_SIZE;
  return Math.min(TERMINAL_FONT_SIZE_MAX, Math.max(TERMINAL_FONT_SIZE_MIN, Math.round(n)));
}

export function clampLineHeight(value: number | undefined): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_TERMINAL_LINE_HEIGHT;
  return Math.min(TERMINAL_LINE_HEIGHT_MAX, Math.max(TERMINAL_LINE_HEIGHT_MIN, Number(n.toFixed(2))));
}

export function normalizeFontFamily(value: string | undefined): string {
  // A hand-edited config.json can hold a number here; .trim() on it threw and
  // left every terminal at "불러오는 중…".
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_TERMINAL_FONT_FAMILY;
}
