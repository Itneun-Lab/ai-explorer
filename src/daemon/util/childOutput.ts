import type { ChildProcess } from 'node:child_process';

/** How long past 'exit' to wait for 'close'. */
export const OUTPUT_GRACE_MS = 2000;

/**
 * Calls `done(code)` once, when `child` has exited and its output has been
 * read to the end.
 *
 * 'exit' can come before the last of stdout (Node's docs say so, and a
 * grandchild still writing to the inherited pipe shows it): an answer taken
 * there may lack its tail, such as the last processes of a list the update
 * guard checks. 'close' comes once every holder of the pipe has let go, so a
 * grandchild left running with it would hold the answer back: `graceMs`
 * past 'exit', the output read so far is taken instead, as before.
 */
export function whenOutputDone(
  child: ChildProcess, done: (code: number | null) => void, graceMs = OUTPUT_GRACE_MS,
): void {
  let fired = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const fire = (code: number | null): void => {
    if (fired) return;
    fired = true;
    clearTimeout(grace);
    done(code);
  };
  child.on('exit', (code: number | null) => {
    grace = setTimeout(() => fire(code), graceMs);
    grace.unref?.();
  });
  child.on('close', (code: number | null) => fire(code));
}
