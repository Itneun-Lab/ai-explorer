import { HttpClient } from '../api/httpClient';
import { getInstance, onRendererChange, resizePending, sentResize, type SentResize } from './instanceRegistry';
import { paneCellDimensions, takesRoom } from './measure';

/**
 * Keeps one 세로탭 그룹 slot's PTY sized to the slot — the single-terminal
 * cut of Pane.svelte's resize logic: debounce container changes, prefer the
 * live xterm measurement, never push a sliver, leave a hidden screen alone,
 * resize xterm locally first, skip sizes the PTY already has, and verify once
 * after the container settles.
 */
export class SlotResizer {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private verifyTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSent: SentResize | null = null;
  private readonly http = new HttpClient();
  private readonly offRenderer: () => void;

  constructor(
    private readonly getEl: () => HTMLElement | null | undefined,
    private readonly getSid: () => string | null,
  ) {
    // A WebGL → DOM renderer fallback changes the cell size without any
    // container resize: re-measure when it is this slot's terminal.
    this.offRenderer = onRendererChange((sid) => { if (sid === this.getSid()) this.schedule(); });
  }

  schedule(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 150);
  }

  dispose(): void {
    this.offRenderer();
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.verifyTimer !== null) clearTimeout(this.verifyTimer);
    this.timer = this.verifyTimer = null;
  }

  private flush(): void {
    this.timer = null;
    const sid = this.getSid();
    const el = this.getEl();
    // A hidden screen keeps its PTY's size; showing it again re-measures
    // (the ResizeObserver and the `current` effect both schedule).
    if (!sid || !el || !takesRoom(el)) return;
    const inst = getInstance(sid);
    const { cols, rows } = inst?.proposeDimensions() ?? paneCellDimensions(el);
    if (cols < 10 || rows < 3) return;
    inst?.resizeLocal(cols, rows);
    const current = inst?.currentDimensions();
    if (current && current.cols === cols && current.rows === rows) return;
    if (resizePending(this.lastSent, sid, cols, rows)) return;
    this.lastSent = sentResize(sid, cols, rows);
    void this.http.resize(sid, cols, rows)
      .then(() => { setTimeout(() => getInstance(sid)?.scrollToBottom(), 500); })
      .catch(() => { this.lastSent = null; });
    if (this.verifyTimer !== null) clearTimeout(this.verifyTimer);
    this.verifyTimer = setTimeout(() => { this.verifyTimer = null; this.schedule(); }, 600);
  }
}
