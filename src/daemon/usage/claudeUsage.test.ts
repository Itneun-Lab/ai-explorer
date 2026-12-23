import { describe, expect, it } from 'vitest';
import { claudePlan, claudeWindows, fetchClaudeUsage, type ClaudeUsageDeps } from './claudeUsage.js';
import type { FetchLike } from './types.js';

const NOW = Date.parse('2026-12-07T02:00:00Z');
const CREDS_PATH = 'C:\\Users\\u\\.claude\\.credentials.json';

/** Shape captured from the real endpoint (2026-12-07), trimmed. */
const USAGE = {
  five_hour: { utilization: 34, resets_at: '2026-12-07T04:19:59.924887+00:00' },
  seven_day: { utilization: 32, resets_at: '2026-12-09T11:59:59.924909+00:00' },
  seven_day_opus: null,
  extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, currency: 'USD' },
  limits: [
    { kind: 'session', group: 'session', percent: 34, percent_precise: 33.2, resets_at: '2026-12-07T04:19:59.924887+00:00', scope: null },
    { kind: 'weekly_all', group: 'weekly', percent: 32, resets_at: '2026-12-09T11:59:59.924909+00:00', scope: null },
    { kind: 'weekly_scoped', group: 'weekly', percent: 3, resets_at: '2026-12-09T11:59:59.925067+00:00', scope: { model: { id: null, display_name: 'Opus' }, surface: null } },
  ],
};
const PROFILE = {
  account: { uuid: 'a', email: 'me@example.com' },
  organization: { uuid: 'o', organization_type: 'claude_team', rate_limit_tier: 'default_claude_max_5x' },
};

interface Reply { status: number; body: unknown; headers?: Record<string, string> }

function deps(opts: {
  creds?: unknown; usage?: Reply; profile?: Reply | 'throw'; env?: Record<string, string>;
} = {}): ClaudeUsageDeps & { calls: Array<{ url: string; headers: Record<string, string> }> } {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const creds = 'creds' in opts ? opts.creds : { claudeAiOauth: { accessToken: 'tok-1', expiresAt: NOW + 3600_000, subscriptionType: 'pro' } };
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const r = url.endsWith('/profile') ? opts.profile ?? { status: 200, body: PROFILE } : opts.usage ?? { status: 200, body: USAGE };
    if (r === 'throw') throw new Error('network down');
    return {
      status: r.status, ok: r.status >= 200 && r.status < 300,
      headers: { get: (n: string) => r.headers?.[n.toLowerCase()] ?? null },
      text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)),
    };
  };
  return {
    calls,
    readText: async (p) => (p === CREDS_PATH && creds !== undefined ? (typeof creds === 'string' ? creds : JSON.stringify(creds)) : null),
    fetch, now: () => NOW, env: opts.env ?? {}, home: 'C:\\Users\\u',
  };
}

describe('fetchClaudeUsage', () => {
  it('reads the limits, account and plan, sending the token only to the oauth endpoints', async () => {
    const d = deps();
    const r = await fetchClaudeUsage(d);
    expect(r).toMatchObject({ tool: 'claude', ok: true, account: 'me@example.com', plan: 'Team 5x', notes: [] });
    expect(r.windows).toEqual([
      { id: 'five_hour', label: '5시간', usedPct: 34, resetsAt: '2026-12-07T04:19:59.924887+00:00', durationSec: 18000 },
      { id: 'weekly', label: '주간', usedPct: 32, resetsAt: '2026-12-09T11:59:59.924909+00:00', durationSec: 604800 },
      { id: 'weekly:model:opus', label: '주간 · Opus', usedPct: 3, resetsAt: '2026-12-09T11:59:59.925067+00:00', durationSec: 604800 },
    ]);
    expect(d.calls.map((c) => c.url).sort()).toEqual([
      'https://api.anthropic.com/api/oauth/profile', 'https://api.anthropic.com/api/oauth/usage',
    ]);
    for (const c of d.calls) {
      expect(c.headers.Authorization).toBe('Bearer tok-1');
      expect(c.headers['anthropic-beta']).toBe('oauth-2025-04-20');
    }
    expect(JSON.stringify(r)).not.toContain('tok-1');
  });

  it('follows CLAUDE_CONFIG_DIR', async () => {
    const d = deps({ env: { CLAUDE_CONFIG_DIR: 'D:\\cc' } });
    const seen: string[] = [];
    const r = await fetchClaudeUsage({ ...d, readText: async (p) => { seen.push(p); return null; } });
    expect(seen).toEqual(['D:\\cc\\.credentials.json']);
    expect(r.problem).toBe('signed-out');
  });

  it('without a login: signed out, or api-key when ANTHROPIC_API_KEY is set; nothing is sent', async () => {
    const d = deps({ creds: undefined });
    expect((await fetchClaudeUsage(d)).problem).toBe('signed-out');
    expect((await fetchClaudeUsage(deps({ creds: undefined, env: { ANTHROPIC_API_KEY: 'sk' } }))).problem).toBe('api-key');
    expect((await fetchClaudeUsage(deps({ creds: { claudeAiOauth: {} } }))).problem).toBe('signed-out');
    expect(d.calls).toEqual([]);
  });

  it('an expired token is reported (never refreshed) and nothing is sent', async () => {
    const d = deps({ creds: { claudeAiOauth: { accessToken: 't', expiresAt: NOW - 1, subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' } } });
    const r = await fetchClaudeUsage(d);
    expect(r).toMatchObject({ ok: false, problem: 'expired', plan: 'Max 20x' });
    expect(d.calls).toEqual([]);
  });

  it('401/403 → rejected, 429 → rate-limited until retry-after, other → error', async () => {
    expect((await fetchClaudeUsage(deps({ usage: { status: 401, body: {} } }))).problem).toBe('rejected');
    const limited = await fetchClaudeUsage(deps({ usage: { status: 429, body: {}, headers: { 'retry-after': '120' } } }));
    expect(limited).toMatchObject({ problem: 'rate-limited', retryAt: new Date(NOW + 120_000).toISOString() });
    expect(await fetchClaudeUsage(deps({ usage: { status: 500, body: 'oops' } }))).toMatchObject({ problem: 'error', message: expect.stringContaining('500') });
    expect((await fetchClaudeUsage(deps({ usage: { status: 200, body: 'not json' } }))).problem).toBe('error');
  });

  it('a failing profile leaves account out and keeps the plan from the login file', async () => {
    const r = await fetchClaudeUsage(deps({ profile: 'throw' }));
    expect(r).toMatchObject({ ok: true, plan: 'Pro' });
    expect(r.account).toBeUndefined();
  });

  it('a broken login file is an error, not a crash', async () => {
    expect((await fetchClaudeUsage(deps({ creds: '{not json' }))).problem).toBe('error');
  });

  it('notes capped extra usage, in the minor units decimal_places names', async () => {
    const usage = { ...USAGE, extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 320, currency: 'USD', decimal_places: 2 } };
    expect((await fetchClaudeUsage(deps({ usage: { status: 200, body: usage } }))).notes).toEqual(['추가 사용량 $3.20 / $50.00']);
    const yen = { ...USAGE, extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 320, currency: 'jpy', decimal_places: 0 } };
    expect((await fetchClaudeUsage(deps({ usage: { status: 200, body: yen } }))).notes).toEqual(['추가 사용량 320 JPY / 5000 JPY']);
  });

  it('retry-after counts from when the 429 came, not when the request left', async () => {
    let t = NOW;
    const d = deps({ usage: { status: 429, body: {}, headers: { 'retry-after': '30' } } });
    const slow: FetchLike = async (url, init) => { const r = await d.fetch(url, init); t = NOW + 8000; return r; };
    const r = await fetchClaudeUsage({ ...d, fetch: slow, now: () => t });
    expect(r.retryAt).toBe(new Date(NOW + 8000 + 30_000).toISOString());
  });
});

describe('claudeWindows', () => {
  it('falls back to the top-level keys when limits[] is missing', () => {
    expect(claudeWindows({ five_hour: { utilization: 10, resets_at: 'x' }, seven_day_opus: { utilization: 5 } })).toEqual([
      { id: 'five_hour', label: '5시간', usedPct: 10, resetsAt: 'x', durationSec: 18000 },
      { id: 'weekly:model:opus', label: '주간 · Opus', usedPct: 5, resetsAt: null, durationSec: 604800 },
    ]);
  });

  it('skips unknown kinds and malformed entries (repeated ids are tidied by the service)', () => {
    const w = claudeWindows({ limits: [
      null, 'x', { kind: 'monthly', percent: 1 },
      { kind: 'weekly_scoped', percent: 1, scope: { surface: { display_name: 'Code' } } },
      { kind: 'weekly_scoped', percent: 2, scope: { surface: { display_name: 'code' } } },
      { kind: 'weekly_scoped', percent: 3, scope: {} },
    ] });
    expect(w.map((x) => [x.id, x.label, x.usedPct])).toEqual([
      ['weekly:surface:code', '주간 · Code', 1],
      ['weekly:surface:code', '주간 · code', 2],
    ]);
  });

  it('a limits[] with only a per-model limit keeps the 5-hour and weekly ones of the top level, first', () => {
    const w = claudeWindows({
      five_hour: { utilization: 40, resets_at: 'a' },
      seven_day: { utilization: 20, resets_at: 'b' },
      seven_day_sonnet: { utilization: 0, resets_at: 'b' },
      limits: [{ kind: 'weekly_scoped', percent: 3, resets_at: 'b', scope: { model: { display_name: 'Fable' } } }],
    });
    // Per-model top-level keys stay out: limits[] names the models it limits.
    expect(w.map((x) => [x.id, x.usedPct])).toEqual([['five_hour', 40], ['weekly', 20], ['weekly:model:fable', 3]]);
  });
});

describe('claudePlan', () => {
  it('names the plan and its multiplier', () => {
    expect(claudePlan('claude_team', 'default_claude_max_5x')).toBe('Team 5x');
    expect(claudePlan('claude_max', 'default_claude_max_20x')).toBe('Max 20x');
    expect(claudePlan('claude_pro', 'default_claude_ai')).toBe('Pro');
    expect(claudePlan(null, 'x')).toBeUndefined();
  });
});
