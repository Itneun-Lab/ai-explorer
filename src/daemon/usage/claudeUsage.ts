import { join } from 'node:path';
import { num, obj, parseJson, str } from './json.js';
import { problemReport, retryAtFrom, type FetchLike, type UsageReport, type UsageWindow } from './types.js';

/**
 * Claude subscription usage: the login Claude Code keeps in
 * `.credentials.json`, sent to the endpoints its own `/usage` reads. Read
 * only — the token is never refreshed here (the running CLI owns that), so a
 * token past its time is reported as expired.
 */

const API = 'https://api.anthropic.com/api/oauth';
const BETA = 'oauth-2025-04-20';
const TIMEOUT_MS = 15_000;
const FIVE_HOURS = 5 * 3600;
const WEEK = 7 * 86400;

export interface ClaudeUsageDeps {
  /** File text, or null when there is no such file. */
  readText: (path: string) => Promise<string | null>;
  fetch: FetchLike;
  now: () => number;
  env: Record<string, string | undefined>;
  home: string;
}

export function claudeCredentialsPath(env: Record<string, string | undefined>, home: string): string {
  return join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), '.credentials.json');
}

const RENEW = 'claude를 한 번 쓰면 다시 보입니다.';

export async function fetchClaudeUsage(deps: ClaudeUsageDeps): Promise<UsageReport> {
  const now = deps.now();
  const text = await deps.readText(claudeCredentialsPath(deps.env, deps.home));
  if (text === null) return noLogin(deps, now);
  let oauth: Record<string, unknown> | null;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null;
    oauth = obj(parsed?.claudeAiOauth);
  } catch {
    return problemReport('claude', now, 'error', 'Claude 로그인 파일을 읽지 못했습니다.');
  }
  const token = str(oauth?.accessToken);
  if (!token) return noLogin(deps, now);
  const fallbackPlan = claudePlan(str(oauth?.subscriptionType), str(oauth?.rateLimitTier));
  const expiresAt = num(oauth?.expiresAt);
  if (expiresAt !== null && expiresAt <= now) {
    return { ...problemReport('claude', now, 'expired', `로그인 토큰이 만료됐습니다. ${RENEW}`), ...(fallbackPlan ? { plan: fallbackPlan } : {}) };
  }

  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json', 'anthropic-beta': BETA };
  const call = (path: string): ReturnType<FetchLike> =>
    deps.fetch(`${API}/${path}`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  // The profile only names the account and plan: its failure leaves those out.
  const [usageRes, profile] = await Promise.all([
    call('usage'),
    call('profile').then(async (r) => (r.ok ? parseJson(await r.text()) : null)).catch(() => null),
  ]);

  if (usageRes.status === 429) {
    // From when the answer came, not when the request left.
    return problemReport('claude', now, 'rate-limited', '요청이 많아 잠시 뒤에 다시 조회합니다.',
      retryAtFrom(usageRes.headers.get('retry-after'), deps.now()));
  }
  if (usageRes.status === 401 || usageRes.status === 403) {
    return problemReport('claude', now, 'rejected', `로그인이 거절됐습니다. ${RENEW} 계속되면 claude에서 /login 하세요.`);
  }
  if (!usageRes.ok) return problemReport('claude', now, 'error', `사용량 서버가 응답하지 않았습니다(${usageRes.status}).`);
  const usage = parseJson(await usageRes.text());
  if (!usage) return problemReport('claude', now, 'error', '사용량 응답을 읽지 못했습니다.');

  const account = obj(profile?.account);
  const org = obj(profile?.organization);
  const plan = claudePlan(str(org?.organization_type), str(org?.rate_limit_tier)) ?? fallbackPlan;
  const email = str(account?.email);
  return {
    tool: 'claude',
    fetchedAt: new Date(now).toISOString(),
    ok: true,
    ...(email ? { account: email } : {}),
    ...(plan ? { plan } : {}),
    windows: claudeWindows(usage),
    notes: extraUsageNotes(obj(usage.extra_usage)),
  };
}

function noLogin(deps: ClaudeUsageDeps, now: number): UsageReport {
  if (str(deps.env.ANTHROPIC_API_KEY)) {
    return problemReport('claude', now, 'api-key', 'API 키로 쓰고 있어 구독 사용량이 없습니다.');
  }
  return problemReport('claude', now, 'signed-out', '이 PC에 Claude 구독 로그인이 없습니다. claude에서 /login 하면 보입니다.');
}

/** "Team 5x", "Max 20x", "Pro": the plan from `claude_team` + `default_claude_max_5x`. */
export function claudePlan(kind: string | null, tier: string | null): string | undefined {
  const base = kind?.trim().replace(/^claude_/, '');
  if (!base) return undefined;
  const name = base.charAt(0).toUpperCase() + base.slice(1);
  const mult = tier?.split('_').pop();
  return mult && /^\d+x$/i.test(mult) ? `${name} ${mult}` : name;
}

/**
 * The limits, from `limits[]` (session / weekly_all / weekly_scoped), with
 * the older top-level keys filling in. The answer carries both today; the
 * 5-hour and weekly ones fill in when `limits[]` lacks them. The per-model
 * ones (`seven_day_opus`…) only when `limits[]` gave nothing, as it leaves
 * out the models it doesn't limit. Ids repeated here are made unique by the
 * service (tidyReport).
 */
export function claudeWindows(usage: Record<string, unknown>): UsageWindow[] {
  const out: UsageWindow[] = [];
  for (const raw of Array.isArray(usage.limits) ? usage.limits : []) {
    const e = obj(raw);
    if (!e) continue;
    const usedPct = num(e.percent) ?? num(e.percent_precise);
    const resetsAt = str(e.resets_at);
    if (e.kind === 'session') {
      out.push({ id: 'five_hour', label: '5시간', usedPct, resetsAt, durationSec: FIVE_HOURS });
    } else if (e.kind === 'weekly_all') {
      out.push({ id: 'weekly', label: '주간', usedPct, resetsAt, durationSec: WEEK });
    } else if (e.kind === 'weekly_scoped') {
      const scope = obj(e.scope);
      for (const dim of ['model', 'surface'] as const) {
        const s = obj(scope?.[dim]);
        const name = str(s?.display_name) ?? str(s?.id);
        if (!name) continue;
        const key = (str(s?.id) ?? name).toLowerCase().replace(/[^a-z0-9.-]+/g, '_');
        out.push({ id: `weekly:${dim}:${key}`, label: `주간 · ${name}`, usedPct, resetsAt, durationSec: WEEK });
        break;
      }
    }
  }
  const fromLimits = out.length > 0;
  const have = new Set(out.map((w) => w.id));
  const legacy: Array<[string, string, string, number]> = [
    ['five_hour', 'five_hour', '5시간', FIVE_HOURS],
    ['seven_day', 'weekly', '주간', WEEK],
    ['seven_day_opus', 'weekly:model:opus', '주간 · Opus', WEEK],
    ['seven_day_sonnet', 'weekly:model:sonnet', '주간 · Sonnet', WEEK],
  ];
  for (const [key, id, label, durationSec] of legacy) {
    if (have.has(id) || (fromLimits && id.startsWith('weekly:'))) continue;
    const w = obj(usage[key]);
    if (!w) continue;
    out.push({ id, label, usedPct: num(w.utilization), resetsAt: str(w.resets_at), durationSec });
  }
  // 5-hour, then weekly, then the rest as they came.
  const rank = (w: UsageWindow): number => (w.id === 'five_hour' ? 0 : w.id === 'weekly' ? 1 : 2);
  return out.map((w, i) => ({ w, i })).sort((a, b) => rank(a.w) - rank(b.w) || a.i - b.i).map(({ w }) => w);
}

/** Paid usage past the plan, when turned on and capped: "추가 사용량 $3.20 / $50.00". */
function extraUsageNotes(extra: Record<string, unknown> | null): string[] {
  if (!extra || extra.is_enabled !== true) return [];
  const limit = num(extra.monthly_limit);
  if (limit === null) return [];
  const used = num(extra.used_credits) ?? 0;
  const cur = str(extra.currency)?.toUpperCase();
  // Amounts come in minor units; decimal_places says how many (2 for USD).
  const places = num(extra.decimal_places);
  const dp = places !== null && Number.isInteger(places) && places >= 0 && places <= 4 ? places : 2;
  const money = (minor: number): string => {
    const v = (minor / 10 ** dp).toFixed(dp);
    return cur === 'USD' ? `$${v}` : `${v}${cur ? ` ${cur}` : ''}`;
  };
  return [`추가 사용량 ${money(used)} / ${money(limit)}`];
}
