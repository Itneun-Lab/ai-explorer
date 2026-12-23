/**
 * 원본 view: the PC terminal keeps its own columns and rows, so a wide browser
 * would show it small in one corner. The font grows until the screen fills the
 * room on the tighter axis (so the bottom rows, where the prompt is, stay in
 * view). It never goes below the phone's size, so a narrow screen keeps
 * scrolling sideways instead of shrinking the text.
 */
export const MIN_FONT = 13;
export const MAX_FONT = 24;

/**
 * Font size for a screen that measures `screenW`×`screenH` px at `font`, to fit
 * `roomW`×`roomH`: clamped, in 0.5 px steps, rounded down. Cell size is not
 * exactly linear in the font size, so the caller measures again after applying
 * it and calls this once more.
 */
export function fitFont(font: number, screenW: number, screenH: number, roomW: number, roomH: number): number {
  if (!(font > 0 && screenW > 0 && screenH > 0 && roomW > 0 && roomH > 0)) return font;
  const k = Math.min(roomW / screenW, roomH / screenH);
  const next = Math.floor(font * k * 2) / 2;
  return Math.min(MAX_FONT, Math.max(MIN_FONT, next));
}

/**
 * fitFont with a memory of fonts that overflowed. Cell size jumps between
 * steps (row height 16 → 18 px going 13.5 → 14), so the guess from a smaller
 * font can overshoot; the next pass shrinks it, and the pass after that guesses
 * the same overshoot again. Seen in the VM (2026-12-12): at some window sizes
 * the screen flipped between two sizes ~10 times a second and the scrollbar
 * came and went. So a font that had to shrink is the ceiling: later passes stay
 * below it. `key` names the room and the screen's cols×rows; when it changes
 * (window resized, PC tab resized) the ceiling is forgotten. Use the room's
 * outer size in the key, not clientWidth, which changes with the scrollbar.
 */
export class FontFitter {
  private key = '';
  private ceiling = Infinity;

  next(font: number, screenW: number, screenH: number, roomW: number, roomH: number, key: string): number {
    if (key !== this.key) {
      this.key = key;
      this.ceiling = Infinity;
    }
    const next = fitFont(font, screenW, screenH, roomW, roomH);
    if (next < font) {
      this.ceiling = Math.min(this.ceiling, font);
      return next;
    }
    if (next > font && next >= this.ceiling) return Math.max(font, this.ceiling - 0.5);
    return next;
  }
}
