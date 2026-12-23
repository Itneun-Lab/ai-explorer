import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { lookupTailscale, parseServe, type TailscaleRun, type TailscaleRunner } from './tailscaleInfo.js';
import { registerRemoteRoutes, type RemoteRoutesApi } from '../http/routes/remote.js';

const PORT = 58490;

const STATUS_OK = JSON.stringify({
  BackendState: 'Running',
  Self: { DNSName: 'My-PC.tail1234.ts.net.', HostName: 'x' },
  CertDomains: ['my-pc.tail1234.ts.net'],
  Peer: { a: { DNSName: 'other.tail1234.ts.net.', UserID: 1 } },
  User: { '1': { LoginName: 'someone@example.com' } },
});
const SERVE_OK = JSON.stringify({
  TCP: { '443': { HTTPS: true } },
  Web: { 'my-pc.tail1234.ts.net:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${PORT}` } } } },
});

/** A fake runner: answers by the first argument; records every call. */
function fake(status: TailscaleRun, serve: TailscaleRun): { run: TailscaleRunner; calls: string[][] } {
  const calls: string[][] = [];
  const run: TailscaleRunner = async (_exe, args) => {
    calls.push([...args]);
    return args[0] === 'status' ? status : serve;
  };
  return { run, calls };
}
const ok = (stdout: string): TailscaleRun => ({ ok: true, stdout });
const look = (f: { run: TailscaleRunner }) => lookupTailscale(PORT, f.run, async () => 'C:\\Tailscale\\tailscale.exe');

describe('lookupTailscale', () => {
  it('reads address, certs and a matching serve', async () => {
    const f = fake(ok(STATUS_OK), ok(SERVE_OK));
    expect(await look(f)).toEqual({
      found: true, running: true, address: 'https://my-pc.tail1234.ts.net', certs: true, serveOk: true, serveOther: false,
    });
    expect(f.calls).toEqual([['status', '--json', '--peers=false'], ['serve', 'status', '--json']]);
  });

  it('keeps nothing but the three status facts', async () => {
    const r = await look(fake(ok(STATUS_OK), ok('{}')));
    expect(JSON.stringify(r)).not.toContain('example.com');
    expect(Object.keys(r).sort()).toEqual(['address', 'certs', 'found', 'running', 'serveOk', 'serveOther']);
  });

  it('missing executable is not found', async () => {
    const f = fake({ ok: false, missing: true }, ok('{}'));
    expect(await look(f)).toMatchObject({ found: false, running: false, address: null });
    expect(f.calls).toHaveLength(1);
  });

  it('a failed or timed-out run is found but not running', async () => {
    expect(await look(fake({ ok: false, missing: false }, ok('{}')))).toMatchObject({ found: true, running: false });
  });

  it('stopped / needs login is not running and skips serve', async () => {
    const f = fake(ok(JSON.stringify({ BackendState: 'NeedsLogin', Self: { DNSName: 'a.ts.net.' } })), ok(SERVE_OK));
    expect(await look(f)).toMatchObject({ found: true, running: false, address: null, serveOk: false });
    expect(f.calls).toHaveLength(1);
  });

  it('no CertDomains means certs off', async () => {
    const s = JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'a.b.ts.net.' }, CertDomains: [] });
    expect(await look(fake(ok(s), ok('')))).toMatchObject({ running: true, certs: false, address: 'https://a.b.ts.net' });
  });

  it('serve pointing at another port is serveOther', async () => {
    const s = JSON.stringify({
      TCP: { '443': { HTTPS: true } },
      Web: { 'my-pc.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } },
    });
    expect(await look(fake(ok(STATUS_OK), ok(s)))).toMatchObject({ serveOk: false, serveOther: true });
  });

  it('never runs when no absolute executable is found', async () => {
    const f = fake(ok(STATUS_OK), ok(SERVE_OK));
    expect(await lookupTailscale(PORT, f.run, async () => null)).toEqual({
      found: false, running: false, address: null, certs: false, serveOk: false, serveOther: false,
    });
    expect(f.calls).toHaveLength(0);
  });

  it('runs the resolved path with status --json --peers=false', async () => {
    const seen: string[] = [];
    const calls: string[][] = [];
    const run: TailscaleRunner = async (exe, args) => {
      seen.push(exe); calls.push([...args]);
      return args[0] === 'status' ? ok(STATUS_OK) : ok(SERVE_OK);
    };
    const exe = 'C:\\Program Files\\Tailscale\\tailscale.exe';
    await lookupTailscale(PORT, run, async () => exe);
    expect(seen).toEqual([exe, exe]);
    expect(calls[0]).toEqual(['status', '--json', '--peers=false']);
  });

  it('empty serve status is neither', async () => {
    expect(await look(fake(ok(STATUS_OK), ok('')))).toMatchObject({ serveOk: false, serveOther: false });
    expect(await look(fake(ok(STATUS_OK), ok('{}')))).toMatchObject({ serveOk: false, serveOther: false });
  });

  it('a failing serve run leaves serve unknown (neither)', async () => {
    expect(await look(fake(ok(STATUS_OK), { ok: false, missing: false }))).toMatchObject({
      running: true, serveOk: false, serveOther: false,
    });
  });

  it('garbage JSON never throws', async () => {
    expect(await look(fake(ok('not json'), ok('{}')))).toMatchObject({ found: true, running: false, address: null });
    expect(await look(fake(ok(STATUS_OK), ok('{{{')))).toMatchObject({ running: true, serveOk: false });
  });

  it('a throwing runner is a clean not-found', async () => {
    const run: TailscaleRunner = async () => { throw new Error('boom'); };
    expect(await lookupTailscale(PORT, run, async () => 'C:\\Tailscale\\tailscale.exe')).toMatchObject({ found: false });
  });
});

describe('parseServe', () => {
  const web = (proxy: string): unknown => ({
    TCP: { '443': { HTTPS: true } },
    Web: { 'h:443': { Handlers: { '/': { Proxy: proxy } } } },
  });
  const proxy = `http://127.0.0.1:${PORT}`;
  const HOST = 'my-pc.tail1234.ts.net';

  it('only https://<this PC>/ on 443 counts as ok', () => {
    expect(parseServe(JSON.parse(SERVE_OK), PORT, HOST)).toEqual({ serveOk: true, serveOther: false });
    // --https=8443
    expect(parseServe({ TCP: { '8443': { HTTPS: true } }, Web: { [`${HOST}:8443`]: { Handlers: { '/': { Proxy: proxy } } } } }, PORT, HOST))
      .toEqual({ serveOk: false, serveOther: true });
    // --set-path=/ai
    expect(parseServe({ TCP: { '443': { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { '/ai': { Proxy: proxy } } } } }, PORT, HOST))
      .toEqual({ serveOk: false, serveOther: true });
    // another port
    expect(parseServe({ TCP: { '443': { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } }, PORT, HOST))
      .toEqual({ serveOk: false, serveOther: true });
    // TCP 443 without HTTPS
    expect(parseServe({ TCP: { '443': { HTTPS: false } }, Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: proxy } } } } }, PORT, HOST))
      .toEqual({ serveOk: false, serveOther: true });
    expect(parseServe({ Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: proxy } } } } }, PORT, HOST))
      .toEqual({ serveOk: false, serveOther: true });
    // another host
    expect(parseServe({ TCP: { '443': { HTTPS: true } }, Web: { 'other.ts.net:443': { Handlers: { '/': { Proxy: proxy } } } } }, PORT, HOST))
      .toEqual({ serveOk: false, serveOther: true });
  });

  it('accepts localhost and 127.0.0.1, with or without a path', () => {
    expect(parseServe(web(`http://localhost:${PORT}`), PORT).serveOk).toBe(true);
    expect(parseServe(web(`http://127.0.0.1:${PORT}/`), PORT).serveOk).toBe(true);
    expect(parseServe(web(`http://127.0.0.1:${PORT}5`), PORT).serveOk).toBe(false);
    expect(parseServe(web(`http://example.com:${PORT}`), PORT).serveOther).toBe(true);
  });
  it('tolerates odd shapes', () => {
    expect(parseServe(null, PORT)).toEqual({ serveOk: false, serveOther: false });
    expect(parseServe({ Web: [] }, PORT)).toEqual({ serveOk: false, serveOther: false });
    expect(parseServe({ Web: { a: { Handlers: 3 } } }, PORT)).toEqual({ serveOk: false, serveOther: false });
  });
});

describe('GET /api/remote/tailscale', () => {
  const api = { status: () => ({ port: 61000 }) } as unknown as RemoteRoutesApi;

  it('looks up with the configured port, only when called', async () => {
    const seen: number[] = [];
    const f = Fastify();
    registerRemoteRoutes(f, {
      remoteWeb: api,
      tailscale: async (port) => {
        seen.push(port);
        return { found: true, running: true, address: 'https://a.ts.net', certs: true, serveOk: false, serveOther: false };
      },
    });
    expect(seen).toEqual([]);
    const res = await f.inject({ method: 'GET', url: '/api/remote/tailscale' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ found: true, address: 'https://a.ts.net' });
    expect(seen).toEqual([61000]);
    await f.close();
  });
});
