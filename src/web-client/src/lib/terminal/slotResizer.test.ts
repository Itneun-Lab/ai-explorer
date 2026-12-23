import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { HttpClient } from '../api/httpClient';
import { announceRendererChange, registerInstance, unregisterInstance } from './instanceRegistry';
import { SlotResizer } from './slotResizer';

/** A slot element with a given on-screen size (jsdom lays nothing out). With no
 *  canvas the cell is 7.7×17: 785 = 14 (scrollbar) + 100 × 7.7 + 1, 510 = 34 + 28 × 17. */
function slot(width: number, height: number): HTMLElement {
  const el = document.createElement('div');
  el.getBoundingClientRect = () => ({ width, height, top: 0, left: 0, right: width, bottom: height, x: 0, y: 0, toJSON: () => ({}) });
  return el;
}

describe('SlotResizer', () => {
  let resize: MockInstance<HttpClient['resize']>;
  beforeEach(() => {
    vi.useFakeTimers();
    resize = vi.spyOn(HttpClient.prototype, 'resize').mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sizes the PTY to a shown slot', () => {
    const r = new SlotResizer(() => slot(785, 510), () => 'S');
    r.schedule();
    vi.advanceTimersByTime(200);
    expect(resize).toHaveBeenCalledWith('S', 100, 28);
    r.dispose();
  });

  // A slot on a screen not shown is display:none and measures 0×0. The
  // fallback size must not reach the PTY: the CLI would redraw for it while
  // hidden, and that output lit the tab's new-output dot (agy, 3.5.52).
  it('leaves the PTY alone while the slot is hidden', () => {
    const r = new SlotResizer(() => slot(0, 0), () => 'S');
    r.schedule();
    vi.advanceTimersByTime(2000);
    expect(resize).not.toHaveBeenCalled();
    r.dispose();
  });

  // WebGL → DOM renderer fallback changes the cell width with no container
  // resize: the slot has to re-measure on its own, for its own terminal only.
  it('re-measures when its terminal changes renderer, and only then', () => {
    const r = new SlotResizer(() => slot(785, 510), () => 'S');
    announceRendererChange('other');
    vi.advanceTimersByTime(200);
    expect(resize).not.toHaveBeenCalled();
    announceRendererChange('S');
    vi.advanceTimersByTime(200);
    expect(resize).toHaveBeenCalledWith('S', 100, 28);
    r.dispose();
    resize.mockClear();
    announceRendererChange('S');
    vi.advanceTimersByTime(200);
    expect(resize).not.toHaveBeenCalled();
  });
  // A live terminal whose PTY size the daemon confirms through `echo`.
  function liveTerminal(sid: string, fits: { cols: number; rows: number }, pty: { cols: number; rows: number }) {
    let stamp = 1;
    const t = {
      pty,
      echo(cols: number, rows: number): void { t.pty = { cols, rows }; stamp++; },
    };
    registerInstance(sid, {
      proposeDimensions: () => fits,
      currentDimensions: () => t.pty,
      confirmedAt: () => stamp,
      resizeLocal: () => {},
      scrollToBottom: () => {},
      focus: () => {},
    });
    return t;
  }

  it('does not ask again while the daemon has not answered', () => {
    liveTerminal('S', { cols: 83, rows: 23 }, { cols: 120, rows: 30 });
    const r = new SlotResizer(() => slot(785, 510), () => 'S');
    r.schedule();
    vi.advanceTimersByTime(200);
    r.schedule();
    vi.advanceTimersByTime(2000);
    expect(resize).toHaveBeenCalledTimes(1);
    expect(resize).toHaveBeenCalledWith('S', 83, 23);
    r.dispose();
    unregisterInstance('S');
  });

  // 2026-12-22 VM: a tab moved from a 4-split slot to a 2-split one (83x23 →
  // 83x49) and back kept its 49-row PTY: the slot still remembered sending
  // 83x23 the first time and took it for a request still on its way.
  it('asks again for a tab that comes back after its PTY was sized elsewhere', () => {
    const t = liveTerminal('S', { cols: 83, rows: 23 }, { cols: 120, rows: 30 });
    let shown: string | null = 'S';
    const r = new SlotResizer(() => slot(785, 510), () => shown);
    r.schedule();
    vi.advanceTimersByTime(200);
    t.echo(83, 23);
    vi.advanceTimersByTime(2000);
    shown = null; // moved to the other group's slot, which sizes it 83x49
    t.echo(83, 49);
    r.schedule();
    vi.advanceTimersByTime(200);
    shown = 'S'; // and back
    r.schedule();
    vi.advanceTimersByTime(200);
    expect(resize.mock.calls).toEqual([['S', 83, 23], ['S', 83, 23]]);
    r.dispose();
    unregisterInstance('S');
  });
});
