import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { UpdateSource } from './release';

export type Fetch = (url: string, init: { signal: AbortSignal; headers: Record<string, string>; cache: 'no-store' }) => Promise<Response>;

/** No answer, or no more data, for this long: give up (the next check tries again). */
const STALL_MS = 60_000;
/** GitHub wants a User-Agent; nothing in it tells who or which PC. */
const HEADERS = { 'User-Agent': 'ai-explorer-updater', 'X-GitHub-Api-Version': '2022-11-28' };

/** Aborts when `beat` isn't called for `ms`. */
function watchdog(ms: number): { signal: AbortSignal; beat(): void; stop(): void } {
  const ac = new AbortController();
  let t = setTimeout(() => ac.abort(new Error('timeout')), ms);
  return {
    signal: ac.signal,
    beat: () => { clearTimeout(t); t = setTimeout(() => ac.abort(new Error('timeout')), ms); },
    stop: () => clearTimeout(t),
  };
}

export class HttpStatusError extends Error {
  constructor(readonly status: number) { super(`HTTP ${status}`); }
}

/** A small text answer (release JSON, .sha256), at most `maxBytes`. */
export async function fetchText(
  fetchFn: Fetch, source: UpdateSource, url: string,
  opts: { accept?: string; maxBytes?: number; stallMs?: number } = {},
): Promise<string> {
  const max = opts.maxBytes ?? 1024 * 1024;
  const dog = watchdog(opts.stallMs ?? STALL_MS);
  try {
    const res = await fetchFn(url, {
      signal: dog.signal, cache: 'no-store', headers: { ...HEADERS, ...(opts.accept ? { Accept: opts.accept } : {}) },
    });
    if (!res.ok) throw new HttpStatusError(res.status);
    if (res.url && !source.allowsFinal(res.url)) throw new Error('redirected to an address that is not allowed');
    if (!res.body) return '';
    const chunks: Uint8Array[] = [];
    let n = 0;
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
      dog.beat();
      n += c.byteLength;
      if (n > max) throw new Error('answer too large');
      chunks.push(c);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    dog.stop();
  }
}

/** Downloads to `<dest>.part`, and names it `dest` only when its size and
 *  hash are right. */
export async function downloadInstaller(
  fetchFn: Fetch, source: UpdateSource, url: string, dest: string, want: { size: number; sha256: string },
  opts: { stallMs?: number } = {},
): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  const dog = watchdog(opts.stallMs ?? STALL_MS);
  let done = false;
  try {
    const res = await fetchFn(url, { signal: dog.signal, cache: 'no-store', headers: HEADERS });
    if (!res.ok) throw new HttpStatusError(res.status);
    if (res.url && !source.allowsFinal(res.url)) throw new Error('redirected to an address that is not allowed');
    if (!res.body) throw new Error('empty answer');
    const hash = createHash('sha256');
    const file = await open(part, 'w');
    let n = 0;
    try {
      for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
        dog.beat();
        n += c.byteLength;
        if (n > want.size) throw new Error('larger than announced');
        hash.update(c);
        await file.writeFile(c);
      }
      await file.sync();
    } finally {
      await file.close();
    }
    if (n !== want.size) throw new Error(`cut short (${n} of ${want.size} bytes)`);
    if (hash.digest('hex') !== want.sha256) throw new Error('hash mismatch');
    await rename(part, dest);
    done = true;
  } finally {
    dog.stop();
    if (!done) await unlink(part).catch(() => { /* not created */ });
  }
}

export async function sha256File(file: string): Promise<string | null> {
  const hash = createHash('sha256');
  try {
    for await (const c of createReadStream(file)) hash.update(c as Buffer);
    return hash.digest('hex');
  } catch {
    return null;
  }
}

/** Removes downloaded installers other than `keep`. */
export async function removeOldInstallers(dir: string, keep: string | null): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const n of names) {
    if (!/^AIExplorer-Setup-[\d.]+-x64\.exe(\.part)?$/.test(n)) continue;
    if (keep !== null && n === basename(keep)) continue;
    await unlink(join(dir, n)).catch(() => { /* in use: next time */ });
  }
}
