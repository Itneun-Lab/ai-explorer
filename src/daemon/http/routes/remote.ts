import type { FastifyInstance } from 'fastify';
import { RemoteOffError, isRemotePort, type RemoteStatus } from '../../remote/RemoteWeb.js';
import { lookupTailscale, type TailscaleInfo } from '../../remote/tailscaleInfo.js';

/**
 * Settings › 원격 웹 (desktop only, over IPC like every other route). Saves
 * on its own — remoteWeb is not part of /api/settings or its "적용" button.
 */

export interface RemoteRoutesApi {
  status(): RemoteStatus;
  setEnabled(on: boolean): Promise<RemoteStatus>;
  setPort(port: number): Promise<RemoteStatus>;
  newCode(): RemoteStatus;
  removeDevice(id: string): RemoteStatus | null;
}

interface RemotePatch { enabled?: boolean; port?: number }

/**
 * `{ enabled?: boolean, port?: integer 1024..65535 }`, at least one, nothing
 * else — checked here rather than by a route schema: the daemon's default
 * Ajv drops unknown members and coerces types ("58490", "true") instead of
 * refusing them.
 */
function readPatch(body: unknown): RemotePatch | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const o = body as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 0 || keys.some((k) => k !== 'enabled' && k !== 'port')) return null;
  const out: RemotePatch = {};
  if (Object.hasOwn(o, 'enabled')) {
    if (typeof o['enabled'] !== 'boolean') return null;
    out.enabled = o['enabled'];
  }
  if (Object.hasOwn(o, 'port')) {
    const p = o['port'];
    if (!isRemotePort(p)) return null;
    out.port = p;
  }
  return out;
}

export function registerRemoteRoutes(
  f: FastifyInstance,
  deps: { remoteWeb: RemoteRoutesApi; /** Tests: a fake lookup. Default: the real, read-only one. */ tailscale?: (port: number) => Promise<TailscaleInfo> },
): void {
  const rw = deps.remoteWeb;
  const tailscale = deps.tailscale ?? ((port: number) => lookupTailscale(port));

  f.get('/api/remote', async () => rw.status());

  // Read-only Tailscale lookup for the settings guide. A separate route (not
  // part of status): it spawns the tailscale CLI, so only when asked for.
  f.get('/api/remote/tailscale', async () => tailscale(rw.status().port));

  // A change that cannot be applied (port in use, file unreadable) is still
  // a 200: the status says why in `error`.
  f.put('/api/remote', async (req, reply) => {
    const patch = readPatch(req.body);
    if (!patch) return reply.code(400).send({ error: 'bad-request' });
    let s: RemoteStatus | null = null;
    // Off first (then the port is only saved); on last (it opens on the new port).
    if (patch.enabled === false) s = await rw.setEnabled(false);
    if (patch.port !== undefined) {
      s = await rw.setPort(patch.port);
      if (s.error !== null) return s;
    }
    if (patch.enabled === true) s = await rw.setEnabled(true);
    return s ?? rw.status();
  });

  f.post('/api/remote/code', async (_req, reply) => {
    try {
      return rw.newCode();
    } catch (err) {
      if (err instanceof RemoteOffError) return reply.code(409).send({ error: 'off' });
      throw err;
    }
  });

  f.delete<{ Params: { id: string } }>('/api/remote/devices/:id', async (req, reply) => {
    const s = rw.removeDevice(req.params.id);
    if (!s) return reply.code(404).send({ error: 'not found' });
    return s;
  });
}
