/**
 * Read-only Tailscale lookup for Settings › 원격 웹's guide. Runs only when
 * the route is called (panel opened / 다시 확인): never at startup, never idle.
 *
 * Only `tailscale status --json` and `tailscale serve status --json` are
 * run — nothing that changes Tailscale. From the first only the state, this
 * device's DNS name and whether HTTPS certificates are on are kept; the rest
 * (other devices, users, emails) is dropped unread and never logged.
 */
import type { RemoteTailscale as TailscaleInfo } from '../../shared/api.js';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { findOnPath } from '../util/cliPath.js';
import { refreshPath, withFreshPath } from '../util/freshPath.js';
import { helperCwd } from '../util/systemRoot.js';
export type { RemoteTailscale as TailscaleInfo } from '../../shared/api.js';

/** What a run came to: its stdout, or only whether the executable was missing. */
export type TailscaleRun = { ok: true; stdout: string } | { ok: false; missing: boolean };
export type TailscaleRunner = (exe: string, args: readonly string[]) => Promise<TailscaleRun>;

const TIMEOUT_MS = 4000;
const MAX_BUFFER = 4 * 1024 * 1024;

export const NOT_FOUND: TailscaleInfo = {
  found: false, running: false, address: null, certs: false, serveOk: false, serveOther: false,
};

/**
 * An absolute path to tailscale.exe, or null (nothing is then spawned): the
 * app can start in a downloaded folder, and a bare name would let Windows
 * run a `tailscale.exe` found there first. %ProgramFiles%\Tailscale when it
 * exists, else a look along a freshly read PATH (absolute entries only, never
 * the current folder), so a Tailscale installed after start is found too.
 */
export async function tailscaleExe(): Promise<string | null> {
  const pf = process.env['ProgramFiles'];
  if (process.platform === 'win32' && pf) {
    const p = join(pf, 'Tailscale', 'tailscale.exe');
    if (existsSync(p)) return p;
  }
  await refreshPath().catch(() => undefined);
  return findOnPath('tailscale.exe', withFreshPath(process.env));
}

export const execRunner: TailscaleRunner = (exe, args) =>
  new Promise((resolve) => {
    try {
      execFile(
        exe, [...args],
        {
          windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: 'utf8',
          cwd: helperCwd(), env: withFreshPath(process.env),
        },
        (err, stdout) => {
          if (err) {
            resolve({ ok: false, missing: (err as NodeJS.ErrnoException).code === 'ENOENT' });
            return;
          }
          resolve({ ok: true, stdout });
        },
      );
    } catch {
      resolve({ ok: false, missing: true });
    }
  });

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `https://<dnsname>` from Self.DNSName (trailing dot dropped, lowercase), or null. */
function addressOf(status: Record<string, unknown>): string | null {
  const self = status['Self'];
  const dns = isObj(self) ? self['DNSName'] : null;
  if (typeof dns !== 'string') return null;
  const host = dns.trim().replace(/\.$/, '').toLowerCase();
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host) ? `https://${host}` : null;
}

/** The port a serve proxy target points at on this machine, or null. */
function localPortOf(target: string): number | null {
  const m = /^(?:https?(?:\+insecure)?:\/\/)?(?:127\.0\.0\.1|localhost):(\d+)(?:[/?#].*)?$/i.exec(target.trim());
  return m ? Number(m[1]) : null;
}

/**
 * serve status JSON → whether this app is served at `https://<this PC>/` on
 * 443 (HTTPS on in TCP['443'], a `<host>:443` site whose `/` handler proxies
 * to 127.0.0.1:<port> or localhost:<port>; `host` is this PC's DNS name when
 * known), and whether there are only other handlers (another port, path,
 * site or HTTPS port).
 */
export function parseServe(
  json: unknown, port: number, host: string | null = null,
): { serveOk: boolean; serveOther: boolean } {
  if (!isObj(json)) return { serveOk: false, serveOther: false };
  const web = json['Web'];
  if (!isObj(web)) return { serveOk: false, serveOther: false };
  const tcp = json['TCP'];
  const tcp443 = isObj(tcp) ? tcp['443'] : null;
  const https443 = isObj(tcp443) && tcp443['HTTPS'] === true;
  const wantHost = host ? host.toLowerCase() : null;
  let any = false;
  let ok = false;
  for (const [key, site] of Object.entries(web)) {
    const handlers = isObj(site) ? site['Handlers'] : null;
    if (!isObj(handlers)) continue;
    if (Object.keys(handlers).length > 0) any = true;
    const m = /^(.+):443$/.exec(key);
    if (!m || !https443) continue;
    if (wantHost !== null && m[1]!.toLowerCase() !== wantHost) continue;
    const root = handlers['/'];
    const proxy = isObj(root) ? root['Proxy'] : null;
    if (typeof proxy === 'string' && localPortOf(proxy) === port) ok = true;
  }
  return { serveOk: ok, serveOther: any && !ok };
}

/** status JSON → the kept fields (without serve). */
export function parseStatus(json: unknown): Pick<TailscaleInfo, 'running' | 'address' | 'certs'> {
  if (!isObj(json)) return { running: false, address: null, certs: false };
  const running = json['BackendState'] === 'Running';
  const domains = json['CertDomains'];
  return {
    running,
    address: running ? addressOf(json) : null,
    certs: Array.isArray(domains) && domains.length > 0,
  };
}

/** Never throws: any failure is a plain "not found" / "not running" result. */
export async function lookupTailscale(
  port: number,
  run: TailscaleRunner = execRunner,
  exe: () => Promise<string | null> = tailscaleExe,
): Promise<TailscaleInfo> {
  try {
    const path = await exe();
    if (!path) return { ...NOT_FOUND }; // never spawn a bare name
    const st = await run(path, ['status', '--json', '--peers=false']);
    if (!st.ok) return st.missing ? { ...NOT_FOUND } : { ...NOT_FOUND, found: true };
    const parsed = parseStatus(parseJson(st.stdout));
    const base: TailscaleInfo = { found: true, ...parsed, serveOk: false, serveOther: false };
    if (!parsed.running) return base;
    const sv = await run(path, ['serve', 'status', '--json']);
    if (!sv.ok) return base;
    const host = parsed.address ? parsed.address.replace(/^https:\/\//, '') : null;
    return { ...base, ...parseServe(parseJson(sv.stdout), port, host) };
  } catch {
    return { ...NOT_FOUND };
  }
}
