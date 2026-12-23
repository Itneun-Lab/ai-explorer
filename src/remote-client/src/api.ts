import type { Me, RemoteKey, RemoteTab } from './types';

/**
 * The remote server's API (same origin; the device token is an HttpOnly
 * cookie set by /api/pair). Every call resolves — never throws — to a result
 * the screens can show as is.
 */
export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; kind: 'unauthorized'; reason: string }
  | { ok: false; kind: 'rejected'; status: number; reason: string }
  | { ok: false; kind: 'network'; reason: string };

export const NETWORK_REASON = 'PC에 연결할 수 없습니다. 네트워크와 PC가 켜져 있는지 확인하세요';
const UNAUTHORIZED_REASON = '이 기기는 연결되어 있지 않습니다. PC에서 받은 코드로 다시 연결하세요';

const unauthorizedListeners = new Set<() => void>();

/** Called on every 401 (the device was removed or never paired). */
export function onUnauthorized(cb: () => void): () => void {
  unauthorizedListeners.add(cb);
  return () => { unauthorizedListeners.delete(cb); };
}

function fallbackReason(status: number): string {
  if (status === 400) return '요청이 올바르지 않습니다';
  if (status === 403) return '이 주소에서는 접근할 수 없습니다';
  if (status === 404) return '찾을 수 없습니다';
  if (status === 409) return '지금은 보낼 수 없습니다';
  if (status === 421) return '허용되지 않은 주소로 열었습니다';
  if (status === 429) return '요청이 너무 많습니다. 잠시 뒤 다시 하세요';
  return `PC에서 요청을 처리하지 못했습니다 (HTTP ${status})`;
}

function reasonOf(json: unknown): string | null {
  if (json && typeof json === 'object' && 'reason' in json) {
    const r = (json as { reason: unknown }).reason;
    if (typeof r === 'string' && r.trim()) return r;
  }
  return null;
}

async function request<T>(
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  pick: (json: unknown) => T,
): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(path, method === 'POST'
      ? {
          method,
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          // Always a JSON body: the server rejects an empty body sent as JSON.
          body: JSON.stringify(body ?? {}),
        }
      : { method, credentials: 'same-origin', cache: 'no-store' });
  } catch {
    return { ok: false, kind: 'network', reason: NETWORK_REASON };
  }

  if (res.status === 401) {
    for (const cb of [...unauthorizedListeners]) cb();
    return { ok: false, kind: 'unauthorized', reason: UNAUTHORIZED_REASON };
  }

  let json: unknown = null;
  try { json = await res.json(); } catch { json = null; }

  if (!res.ok) {
    return { ok: false, kind: 'rejected', status: res.status, reason: reasonOf(json) ?? fallbackReason(res.status) };
  }
  if (json && typeof json === 'object' && (json as { ok?: unknown }).ok === false) {
    return { ok: false, kind: 'rejected', status: res.status, reason: reasonOf(json) ?? '요청이 거절되었습니다' };
  }
  return { ok: true, data: pick(json) };
}

const nothing = (): null => null;

const tabPath = (id: string): string => `/api/tabs/${encodeURIComponent(id)}`;

export function getMe(): Promise<ApiResult<Me>> {
  return request('GET', '/api/me', undefined, (j) => j as Me);
}

export function pair(code: string, name: string): Promise<ApiResult<{ name: string }>> {
  return request('POST', '/api/pair', { code, name }, (j) => ({ name: String((j as { name?: unknown })?.name ?? name) }));
}

export function logout(): Promise<ApiResult<null>> {
  return request('POST', '/api/logout', undefined, nothing);
}

export function getTabs(): Promise<ApiResult<RemoteTab[]>> {
  return request('GET', '/api/tabs', undefined, (j) => ((j as { tabs?: RemoteTab[] })?.tabs ?? []));
}

export function instruct(id: string, text: string): Promise<ApiResult<null>> {
  return request('POST', `${tabPath(id)}/instruct`, { text }, nothing);
}

export function sendKey(id: string, key: RemoteKey): Promise<ApiResult<null>> {
  return request('POST', `${tabPath(id)}/key`, { key }, nothing);
}

export function getPushKey(): Promise<ApiResult<string>> {
  return request('GET', '/api/push/key', undefined, (j) => String((j as { publicKey?: unknown })?.publicKey ?? ''));
}

export function subscribePush(subscription: PushSubscriptionJSON): Promise<ApiResult<null>> {
  return request('POST', '/api/push/subscribe', { subscription }, nothing);
}

export function testPush(): Promise<ApiResult<null>> {
  return request('POST', '/api/push/test', undefined, nothing);
}

export function screenPath(id: string): string {
  return `${tabPath(id)}/screen`;
}

/** WebSocket URL on the page's own host (wss behind tailscale serve). */
export function wsUrl(path: string, loc: Pick<Location, 'protocol' | 'host'> = location): string {
  return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}${path}`;
}
