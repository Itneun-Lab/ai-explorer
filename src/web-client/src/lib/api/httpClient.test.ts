import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { stubHost, unstubHost } from '../testHost';
import { HttpClient, ToolRetiredError, ToolUpdatingError } from './httpClient';

let mockFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockFetch = vi.fn();
  // The old fetch-shaped mock, answering for the app's bridge.
  stubHost(async (method, url, body) => {
    const res = await mockFetch(url, { method, ...(body !== undefined ? { body } : {}) }) as Response;
    return { status: res.status, body: await res.text() };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  unstubHost();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('HttpClient.health', () => {
  it('GETs /api/health', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ ok: true }));
    const c = new HttpClient();
    const r = await c.health();
    expect(r).toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledWith('/api/health', { method: 'GET' });
  });

  it('throws an HttpError surfacing the server message, with status 401', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ error: 'unauthorized' }, 401));
    const c = new HttpClient();
    // messageFromBody prefers the server's own error text over the generic
    // "HTTP 401 …" string so UI toasts show something actionable; the
    // numeric status stays available on .status for branching (re-login).
    await expect(c.health()).rejects.toMatchObject({ message: 'unauthorized', status: 401 });
  });
});

describe('HttpClient.listSessions / createSession / killSession', () => {
  it('listSessions returns the rows', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ sessions: [{ id: 's-1' }] }));
    const c = new HttpClient();
    const r = await c.listSessions();
    expect(r).toEqual([{ id: 's-1' }]);
  });

  it('createSession POSTs JSON and returns the id', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ id: 's-new' }));
    const c = new HttpClient();
    const r = await c.createSession({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
    expect(r).toBe('s-new');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/sessions',
      { method: 'POST', body: JSON.stringify({ tool: 'claude', cwd: '.', cols: 80, rows: 24 }) },
    );
  });

  it('killSession sends DELETE without content-type', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ ok: true }));
    const c = new HttpClient();
    await c.killSession('s-1');
    const [, init] = mockFetch.mock.calls[0]!;
    expect(init.method).toBe('DELETE');
    expect(init.headers).toBeUndefined();
  });
});

describe('HttpClient restore', () => {
  it('pendingRestore returns offers', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ offers: [{ id: 'o-1' }] }));
    const c = new HttpClient();
    const r = await c.pendingRestore();
    expect(r).toEqual([{ id: 'o-1' }]);
  });

  it('acceptRestore returns the new id', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ newId: 's-new' }));
    const c = new HttpClient();
    const r = await c.acceptRestore('o-1', { cols: 80, rows: 24 });
    expect(r).toBe('s-new');
  });
});

describe('HttpClient over the Electron IPC bridge', () => {
  it('sends through aiExplorerHost.daemon.request', async () => {
    const { request } = stubHost(() => ({ status: 200, body: JSON.stringify({ id: 's-ipc' }) }));
    const c = new HttpClient();
    const id = await c.createSession({ tool: 'claude', cwd: '.', cols: 80, rows: 24 });
    expect(id).toBe('s-ipc');
    expect(request).toHaveBeenCalledWith('POST', '/api/sessions', expect.stringContaining('"tool":"claude"'));
  });

  it('maps a non-2xx IPC reply to HttpError, and an empty 204 reply to no value', async () => {
    const replies = [{ status: 404, body: JSON.stringify({ error: 'session not found' }) }, { status: 204, body: '' }];
    const { request } = stubHost(() => replies.shift()!);
    const c = new HttpClient();
    await expect(c.openFolder('nope')).rejects.toMatchObject({ status: 404, message: 'session not found' });
    await expect(c.killSession('s1')).resolves.toBeUndefined();
    expect(request).toHaveBeenLastCalledWith('DELETE', '/api/sessions/s1', undefined);
  });
});

describe('tab starts refused while the CLI is being updated', () => {
  it('come back as a ToolUpdatingError that says so, for new tab, restart and restore', async () => {
    const c = new HttpClient();
    const starts = [
      () => c.createSession({ tool: 'codex', cwd: 'C:\p', cols: 80, rows: 24 } as never),
      () => c.restartSession('s1', { cols: 80, rows: 24 }),
      () => c.acceptRestore('s1', { cols: 80, rows: 24 }),
    ];
    for (const start of starts) {
      mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'tool-updating', tool: 'codex' }, 409));
      const err = await start().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ToolUpdatingError);
      expect((err as Error).message).toContain('Codex 업데이트가 진행 중');
    }
  });

  it('an AI-only install refusing a tool says so in words', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'tool-retired', tool: 'shell' }, 409));
    const err = await new HttpClient().createSession({ tool: 'shell', cwd: 'C:\p', cols: 80, rows: 24 } as never)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolRetiredError);
    expect((err as Error).message).toContain('이 설치에서는 Shell을(를) 사용할 수 없습니다');
  });

  it('other refusals stay as they were', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ error: 'not-installed', tool: 'codex' }, 409));
    await expect(new HttpClient().createSession({ tool: 'codex', cwd: 'C:\p', cols: 80, rows: 24 } as never))
      .rejects.toMatchObject({ message: 'not-installed', status: 409 });
  });
});
