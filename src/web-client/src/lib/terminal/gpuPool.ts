/**
 * Which terminals draw with WebGL. Chromium keeps 16 live contexts per page
 * and drops the OLDEST beyond that — with many tabs open, possibly the one
 * on screen. The tabs shown most recently keep theirs; one that gives it up
 * while hidden gets a new one when it is shown again.
 */
export interface GpuUser {
  isShown(): boolean;
  /** Hand drawing back to the DOM renderer. */
  dropGpu(): void;
}

export const MAX_GPU = 8;

/** Least recently shown first. */
const users = new Set<GpuUser>();

/** `u` is about to draw with WebGL (or still does): make it the most recent
 *  and take the context of hidden ones beyond the limit. */
export function takeGpu(u: GpuUser): void {
  users.delete(u);
  users.add(u);
  for (const old of [...users]) {
    if (users.size <= MAX_GPU) return;
    if (old === u || old.isShown()) continue;
    users.delete(old);
    old.dropGpu();
  }
}

export function leaveGpu(u: GpuUser): void {
  users.delete(u);
}
