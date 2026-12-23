import { describe, expect, it } from 'vitest';
import { codexCredentialStore, fetchCodexUsage, jwtClaims, rateWindows, type CodexUsageDeps } from './codexUsage.js';
import type { FetchLike } from './types.js';

const NOW = Date.parse('2026-12-07T02:00:00Z');
const AUTH_PATH = 'C:\\Users\\u\\.codex\\auth.json';

function jwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64(claims)}.sig`;
}
const ACCESS = jwt({
  exp: NOW / 1000 + 86400,
  'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'acc' },
  'https://api.openai.com/profile': { email: 'claim@example.com' },
});

/** Shape captured from the real endpoint (2026-12-07), trimmed. */
const USAGE = {
  email: 'me@example.com',
  plan_type: 'plus',
  rate_limit: {
    allowed: true, limit_reached: false,
    primary_window: { used_percent: 13, limit_window_seconds: 18000, reset_after_seconds: 9327, reset_at: 1796617823 },
    secondary_window: { used_percent: 16, limit_window_seconds: 604800, reset_after_seconds: 280685, reset_at: 1796889181 },
  },
  code_review_rate_limit: null,
  additional_rate_limits: null,
  credits: { has_credits: false, unlimited: false, balance: '0' },
};

interface Reply { status: number; body: unknown; headers?: Record<string, string> }

const CONFIG_PATH = 'C:\\Users\\u\\.codex\\config.toml';

function deps(opts: { auth?: unknown; reply?: Reply; config?: string; env?: Record<string, string> } = {}): CodexUsageDeps & { calls: Array<{ url: string; headers: Record<string, string> }> } {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const auth = 'auth' in opts ? opts.auth : { auth_mode: 'chatgpt', tokens: { access_token: ACCESS, account_id: 'acc', id_token: jwt({ email: 'id@example.com' }) } };
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const r = opts.reply ?? { status: 200, body: USAGE };
    return {
      status: r.status, ok: r.status >= 200 && r.status < 300,
      headers: { get: (n: string) => r.headers?.[n.toLowerCase()] ?? null },
      text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)),
    };
  };
  return {
    calls,
    readText: async (p) => (p === AUTH_PATH && auth !== undefined ? JSON.stringify(auth)
      : p === CONFIG_PATH && opts.config !== undefined ? opts.config : null),
    fetch, now: () => NOW, env: opts.env ?? {}, home: 'C:\\Users\\u',
  };
}

describe('fetchCodexUsage', () => {
  it('reads both windows, account and plan', async () => {
    const d = deps();
    const r = await fetchCodexUsage(d);
    expect(r).toMatchObject({ tool: 'codex', ok: true, account: 'me@example.com', plan: 'Plus', notes: [] });
    expect(r.windows).toEqual([
      { id: 'five_hour', label: '5시간', usedPct: 13, resetsAt: new Date(1796617823 * 1000).toISOString(), durationSec: 18000 },
      { id: 'weekly', label: '주간', usedPct: 16, resetsAt: new Date(1796889181 * 1000).toISOString(), durationSec: 604800 },
    ]);
    expect(d.calls).toHaveLength(1);
    expect(d.calls[0]!.url).toBe('https://chatgpt.com/backend-api/wham/usage');
    expect(d.calls[0]!.headers).toMatchObject({ Authorization: `Bearer ${ACCESS}`, 'ChatGPT-Account-Id': 'acc' });
    expect(JSON.stringify(r)).not.toContain(ACCESS);
  });

  it('takes account and plan from the token when the answer lacks them', async () => {
    const r = await fetchCodexUsage(deps({ reply: { status: 200, body: { rate_limit: USAGE.rate_limit } } }));
    expect(r).toMatchObject({ account: 'claim@example.com', plan: 'Plus' });
  });

  it('without tokens: api-key when only an API key is there, else signed out; nothing is sent', async () => {
    const d = deps({ auth: { OPENAI_API_KEY: 'sk-x', tokens: null } });
    expect((await fetchCodexUsage(d)).problem).toBe('api-key');
    expect((await fetchCodexUsage(deps({ auth: undefined }))).problem).toBe('signed-out');
    expect((await fetchCodexUsage(deps({ auth: { OPENAI_API_KEY: null } }))).problem).toBe('signed-out');
    expect((await fetchCodexUsage(deps({ auth: undefined, env: { OPENAI_API_KEY: 'sk' } }))).problem).toBe('api-key');
    expect((await fetchCodexUsage(deps({ auth: { tokens: null }, env: { OPENAI_API_KEY: 'sk' } }))).problem).toBe('api-key');
    expect(d.calls).toEqual([]);
  });

  it('a login kept in the OS keyring (or not kept) is said so, not called signed out; the keyring is not read', async () => {
    for (const mode of ['keyring', 'auto']) {
      const r = await fetchCodexUsage(deps({ auth: undefined, config: `model = "x"\ncli_auth_credentials_store = "${mode}"\n[profiles.a]\n` }));
      expect(r).toMatchObject({ ok: false, problem: 'unsupported', message: expect.stringContaining('키링') });
    }
    expect((await fetchCodexUsage(deps({ auth: undefined, config: "cli_auth_credentials_store = 'ephemeral'" }))).problem).toBe('unsupported');
    expect((await fetchCodexUsage(deps({ auth: undefined, config: 'cli_auth_credentials_store = "file"' }))).problem).toBe('signed-out');
    // Inside a table it is not the top-level setting.
    expect((await fetchCodexUsage(deps({ auth: undefined, config: '[x]\ncli_auth_credentials_store = "keyring"' }))).problem).toBe('signed-out');
    // An unreadable config.toml is no reason to fail.
    const broken = deps({ auth: undefined });
    const r = await fetchCodexUsage({ ...broken, readText: async (p) => { if (p === CONFIG_PATH) throw new Error('EACCES'); return null; } });
    expect(r.problem).toBe('signed-out');
  });

  it('retry-after counts from when the 429 came', async () => {
    let t = NOW;
    const d = deps({ reply: { status: 429, body: {}, headers: { 'retry-after': '30' } } });
    const slow: FetchLike = async (url, init) => { const r = await d.fetch(url, init); t = NOW + 8000; return r; };
    expect((await fetchCodexUsage({ ...d, fetch: slow, now: () => t })).retryAt).toBe(new Date(NOW + 38_000).toISOString());
  });

  it('an expired token (exp) is reported, not sent', async () => {
    const d = deps({ auth: { tokens: { access_token: jwt({ exp: NOW / 1000 - 1 }) } } });
    expect((await fetchCodexUsage(d)).problem).toBe('expired');
    expect(d.calls).toEqual([]);
  });

  it('401 → rejected, 429 → rate-limited, an HTML page → error', async () => {
    expect((await fetchCodexUsage(deps({ reply: { status: 403, body: {} } }))).problem).toBe('rejected');
    expect(await fetchCodexUsage(deps({ reply: { status: 429, body: {}, headers: { 'retry-after': '30' } } })))
      .toMatchObject({ problem: 'rate-limited', retryAt: new Date(NOW + 30_000).toISOString() });
    expect((await fetchCodexUsage(deps({ reply: { status: 200, body: '<html>challenge</html>' } }))).problem).toBe('error');
  });

  it('extra limits and credits', async () => {
    const body = {
      ...USAGE,
      additional_rate_limits: [
        { limit_name: 'GPT-6 Astra', rate_limit: { primary_window: { used_percent: 50, limit_window_seconds: 18000, reset_at: null } } },
        { rate_limit: { primary_window: { used_percent: 1 } } },
      ],
      code_review_rate_limit: { primary_window: { used_percent: 2, limit_window_seconds: 604800 } },
      credits: { has_credits: true, balance: '120' },
    };
    const r = await fetchCodexUsage(deps({ reply: { status: 200, body } }));
    expect(r.windows.map((w) => [w.id, w.label, w.usedPct])).toEqual([
      ['five_hour', '5시간', 13], ['weekly', '주간', 16],
      ['GPT-6 Astra:five_hour', 'GPT-6 Astra · 5시간', 50],
      ['코드 리뷰:weekly', '코드 리뷰 · 주간', 2],
    ]);
    expect(r.notes).toEqual(['크레딧 120']);
    expect((await fetchCodexUsage(deps({ reply: { status: 200, body: { ...USAGE, credits: { unlimited: true } } } }))).notes).toEqual(['크레딧 무제한']);
  });
});

describe('rateWindows', () => {
  it('uses reset_after_seconds when reset_at is missing, and names odd lengths', () => {
    expect(rateWindows({ primary_window: { used_percent: '7', limit_window_seconds: 3 * 86400, reset_after_seconds: 60 } }, null, NOW))
      .toEqual([{ id: 'primary', label: '3일', usedPct: 7, resetsAt: new Date(NOW + 60_000).toISOString(), durationSec: 259200 }]);
    expect(rateWindows({ secondary_window: { used_percent: null } }, null, NOW))
      .toEqual([{ id: 'secondary', label: '한도', usedPct: null, resetsAt: null, durationSec: null }]);
  });

  it('reset_at 0 (not started) or out of Date range: no reset time, and the other rows stay', () => {
    const w = rateWindows({
      primary_window: { used_percent: 1, limit_window_seconds: 18000, reset_at: 1e300 },
      secondary_window: { used_percent: 2, limit_window_seconds: 604800, reset_at: 0, reset_after_seconds: 0 },
    }, null, NOW);
    expect(w.map((x) => [x.id, x.usedPct, x.resetsAt])).toEqual([['five_hour', 1, null], ['weekly', 2, null]]);
    // A bad reset_at falls back to reset_after_seconds.
    expect(rateWindows({ primary_window: { reset_at: 0, reset_after_seconds: 60 } }, null, NOW)[0]!.resetsAt)
      .toBe(new Date(NOW + 60_000).toISOString());
  });
});

describe('codexCredentialStore', () => {
  it('reads the top-level setting only', () => {
    expect(codexCredentialStore('a = 1\ncli_auth_credentials_store = "Keyring" # os\n')).toBe('keyring');
    expect(codexCredentialStore('[t]\ncli_auth_credentials_store = "keyring"')).toBeNull();
    expect(codexCredentialStore(null)).toBeNull();
  });
});

describe('jwtClaims', () => {
  it('decodes the payload and tolerates junk', () => {
    expect(jwtClaims(jwt({ a: 1 }))).toEqual({ a: 1 });
    expect(jwtClaims('x.%%%.y')).toBeNull();
    expect(jwtClaims(null)).toBeNull();
  });
});
