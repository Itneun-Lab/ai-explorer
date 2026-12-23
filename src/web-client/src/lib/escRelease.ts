/**
 * Runs `back` once the Esc that closed a menu is released, not on keydown:
 * a held Esc repeats, and once the terminal has the keyboard the repeats
 * would reach the CLI (an Esc to a working CLI stops it). Leaving the window
 * or a click before the release cancels it: the click may have put the
 * keyboard somewhere else, and the release must not take it back from there.
 * A key typed before the release does not cancel it (fast typing overlaps
 * the release; the keyboard still goes back).
 */
export function onEscRelease(back: () => void): void {
  const done = (): void => {
    window.removeEventListener('keyup', up, true);
    window.removeEventListener('pointerdown', done, true);
    window.removeEventListener('blur', done);
  };
  const up = (ev: KeyboardEvent): void => {
    if (ev.key !== 'Escape') return;
    done();
    back();
  };
  window.addEventListener('keyup', up, true);
  window.addEventListener('pointerdown', done, true);
  window.addEventListener('blur', done);
}
