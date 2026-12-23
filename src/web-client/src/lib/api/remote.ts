import { daemonRequest } from './transport';
import { HttpError } from './httpClient';
import type { RemoteStatus, RemoteTailscale } from './types';

/** Settings › 원격 웹 calls. Every one answers the full status; a non-2xx
 *  reply throws HttpError (callers show a short line, never let it escape). */
async function call(method: string, url: string, body?: unknown): Promise<RemoteStatus> {
  const res = await daemonRequest(method, url, body === undefined ? undefined : JSON.stringify(body));
  if (res.status < 200 || res.status >= 300) throw new HttpError(res.status, url, '', res.body);
  return JSON.parse(res.body) as RemoteStatus;
}

/** Runs the daemon's read-only Tailscale lookup (spawns the CLI: call sparingly). */
export async function getRemoteTailscale(): Promise<RemoteTailscale> {
  const url = '/api/remote/tailscale';
  const res = await daemonRequest('GET', url);
  if (res.status < 200 || res.status >= 300) throw new HttpError(res.status, url, '', res.body);
  return JSON.parse(res.body) as RemoteTailscale;
}

export const getRemote =(): Promise<RemoteStatus> => call('GET', '/api/remote');
export const putRemote = (patch: { enabled?: boolean; port?: number }): Promise<RemoteStatus> =>
  call('PUT', '/api/remote', patch);
export const newRemoteCode = (): Promise<RemoteStatus> => call('POST', '/api/remote/code');
export const deleteRemoteDevice = (id: string): Promise<RemoteStatus> =>
  call('DELETE', `/api/remote/devices/${encodeURIComponent(id)}`);
