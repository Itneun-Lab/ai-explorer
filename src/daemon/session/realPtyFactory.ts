import * as pty from 'node-pty';
import { bundledConptyDll, FirstDa1Answerer } from './conpty.js';
import type { FakePty, PtyFactory } from './PtyManager.js';

let reported = false;

/**
 * node-pty (1.1.0) relays each terminal's output through a worker thread (a
 * whole V8 isolate). It ends that worker only on kill() of an inbox-ConPTY
 * terminal; with the bundled ConPTY only if output still arrives after
 * kill(), and on a shell's own exit never — so every AI tab closed or idle-
 * suspended left one behind (seen live: 12 worker pipes for 8 open tabs).
 * dispose() drains for 1 s and then terminates the worker; it is safe to call
 * again (the inbox path ignores a second call).
 */
export function releaseConoutWorker(p: unknown): void {
  const worker = (p as { _agent?: { _conoutSocketWorker?: { dispose?: () => void } } })
    ._agent?._conoutSocketWorker;
  worker?.dispose?.();
}

/** Produces a real node-pty IPty wrapped as FakePty (shape matches). */
export const realPtyFactory: PtyFactory = (shell, args, options) => {
  const dllPresent = bundledConptyDll() !== null;
  if (!reported) {
    reported = true;
    console.error(`[ai-explorer] bundled ConPTY ${dllPresent ? 'available' : 'missing — using inbox'}`);
  }
  const useConptyDll = dllPresent && options.bundledConpty === true;
  // A string is node-pty's "command line as written" form: it is appended
  // to the program path untouched instead of quoted argument by argument.
  const p = pty.spawn(shell, options.rawCommandLine ? args.join(' ') : args, {
    cwd: options.cwd,
    cols: options.cols,
    rows: options.rows,
    env: options.env as Record<string, string>,
    name: options.name,
    useConptyDll,
  });

  const da1 = useConptyDll ? new FirstDa1Answerer((reply) => p.write(reply)) : null;
  return {
    get pid() { return p.pid; },
    onData: (cb) => {
      p.onData((d) => {
        const out = da1 ? da1.filter(d) : d;
        if (out) cb(out);
      });
    },
    onExit: (cb) => { p.onExit(cb); },
    write: (d) => p.write(d),
    resize: (c, r) => p.resize(c, r),
    kill: () => p.kill(),
    release: () => releaseConoutWorker(p),
  };
};
