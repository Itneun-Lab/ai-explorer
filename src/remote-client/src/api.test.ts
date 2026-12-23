import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from './api';

type FetchArgs = [string, RequestInit | undefined];
let calls: FetchArgs[];

function respond(status: number, body: unknown): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return new Response(text, { status, headers: { 'Content-Type': 'application/json' } });
  }));
}

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api — results', () => {
  it('turns 401 into an "unauthorized" result and tells the listeners', async () => {
    respond(401, { error: 'auth' });
    const seen = vi.fn();
    const off = api.onUnauthorized(seen);
    const r = await api.getMe();
    off();
    expect(r).toEqual({ ok: false, kind: 'unauthorized', reason: expect.any(String) });
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('passes the server reason of a 409 through', async () => {
    respond(409, { ok: false, reason: '작업 중입니다. 끝난 뒤 보낼 수 있습니다' });
    const r = await api.instruct('t1', 'hi');
    expect(r).toEqual({ ok: false, kind: 'rejected', status: 409, reason: '작업 중입니다. 끝난 뒤 보낼 수 있습니다' });
  });

  it('passes the server reason of a failed pairing (400) through', async () => {
    respond(400, { ok: false, reason: '코드가 맞지 않습니다' });
    const r = await api.pair('123456', '내 휴대폰');
    expect(r).toMatchObject({ ok: false, kind: 'rejected', reason: '코드가 맞지 않습니다' });
  });

  it('treats a 200 with ok:false (시험 알림) as rejected', async () => {
    respond(200, { ok: false, reason: '이 기기는 알림을 등록하지 않았습니다' });
    const r = await api.testPush();
    expect(r).toMatchObject({ ok: false, kind: 'rejected', reason: '이 기기는 알림을 등록하지 않았습니다' });
  });

  it('gives a Korean message when the network fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    const r = await api.getTabs();
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe('network');
      expect(r.reason).toMatch(/[가-힣]/);
    }
  });

  it('gives a Korean message for an error without a JSON body', async () => {
    respond(502, '<html>bad gateway</html>');
    const r = await api.getTabs();
    expect(r).toMatchObject({ ok: false, kind: 'rejected', status: 502 });
    if (!r.ok) expect(r.reason).toMatch(/[가-힣]/);
  });

  it('returns the data of a successful call', async () => {
    respond(200, { tabs: [{ id: 'a' }] });
    const r = await api.getTabs();
    expect(r).toEqual({ ok: true, data: [{ id: 'a' }] });
  });

  it('reads the VAPID key', async () => {
    respond(200, { publicKey: 'BAbc' });
    expect(await api.getPushKey()).toEqual({ ok: true, data: 'BAbc' });
  });
});

describe('api — requests', () => {
  it('sends POSTs as same-origin JSON', async () => {
    respond(200, { ok: true });
    await api.sendKey('t 1', 'esc');
    const [url, init] = calls[0]!;
    expect(url).toBe('/api/tabs/t%201/key');
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('same-origin');
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
    expect(JSON.parse(String(init?.body))).toEqual({ key: 'esc' });
  });

  it('sends an empty JSON object for POSTs without a payload', async () => {
    respond(200, { ok: true });
    await api.logout();
    await api.testPush();
    expect(calls.map(([u, i]) => [u, i?.body])).toEqual([['/api/logout', '{}'], ['/api/push/test', '{}']]);
  });

  it('sends the instruction text and the pairing fields as given', async () => {
    respond(200, { ok: true, name: 'x' });
    await api.instruct('t1', '다음 단계 진행해');
    await api.pair('123456', '내 휴대폰');
    expect(JSON.parse(String(calls[0]![1]?.body))).toEqual({ text: '다음 단계 진행해' });
    expect(JSON.parse(String(calls[1]![1]?.body))).toEqual({ code: '123456', name: '내 휴대폰' });
  });
});

describe('wsUrl', () => {
  it('uses wss on https and ws on http, same host', () => {
    expect(api.wsUrl('/api/events', { protocol: 'https:', host: 'pc.tail1.ts.net' })).toBe('wss://pc.tail1.ts.net/api/events');
    expect(api.wsUrl('/api/events', { protocol: 'http:', host: '127.0.0.1:58490' })).toBe('ws://127.0.0.1:58490/api/events');
  });

  it('builds the screen socket path with an encoded id', () => {
    expect(api.screenPath('a/b')).toBe('/api/tabs/a%2Fb/screen');
  });
});
