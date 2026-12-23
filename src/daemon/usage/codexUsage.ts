import { join } from 'node:path';
import { num, obj, parseJson, str } from './json.js';
import { isoTime, problemReport, retryAtFrom, windowName, type FetchLike, type UsageReport, type UsageWindow } from './types.js';

/**
 * Codex (ChatGPT plan) usage: the login codex keeps in `auth.json`, sent to
 * the endpoint codex itself reads its limits from. Read only — expiry comes
 * from the token's own `exp`, and an expired token is reported, not renewed.
 */

const URL = 'https://chatgpt.com/backend-api/wham/usage';
const TIMEOUT_MS = 15_000;
const AUTH_CLAIM = 'https://api.openai.com/auth';
const PROFILE_CLAIM = 'https://api.openai.com/profile';

export interface CodexUsageDeps {
  readText: (path: string) => Promise<string | null>;
  fetch: FetchLike;
  now: () => number;
  env: Record<string, string | undefined>;
  home: string;
}

function codexHome(env: Record<string, string | undefined>, home: string): string {
  return env.CODEX_HOME || join(home, '.codex');
}

export function codexAuthPath(env: Record<string, string | undefined>, home: string): string {
  return join(codexHome(env, home), 'auth.json');
}

const RENEW = 'codex를 한 번 쓰면 다시 보입니다.';

export async function fetchCodexUsage(deps: CodexUsageDeps): Promise<UsageReport> {
  const now = deps.now();
  const text = await deps.readText(codexAuthPath(deps.env, deps.home));
  if (text === null) return noLoginFile(deps, now);
  const auth = parseJson(text);
  if (!auth) return problemReport('codex', now, 'error', 'Codex 로그인 파일을 읽지 못했습니다.');
  const tokens = obj(auth.tokens);
  const token = str(tokens?.access_token);
  if (!token) return str(auth.OPENAI_API_KEY) || str(deps.env.OPENAI_API_KEY) ? apiKey(now) : signedOut(now);
  const access = jwtClaims(token);
  const id = jwtClaims(str(tokens?.id_token));
  const claimPlan = str(obj(access?.[AUTH_CLAIM])?.chatgpt_plan_type) ?? str(obj(id?.[AUTH_CLAIM])?.chatgpt_plan_type);
  const claimEmail = str(obj(access?.[PROFILE_CLAIM])?.email) ?? str(access?.email) ?? str(id?.email);
  const exp = num(access?.exp);
  if (exp !== null && exp * 1000 <= now) {
    return problemReport('codex', now, 'expired', `로그인 토큰이 만료됐습니다. ${RENEW}`);
  }

  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  const accountId = str(tokens?.account_id);
  if (accountId) headers['ChatGPT-Account-Id'] = accountId;
  const res = await deps.fetch(URL, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 429) {
    // From when the answer came, not when the request left.
    return problemReport('codex', now, 'rate-limited', '요청이 많아 잠시 뒤에 다시 조회합니다.',
      retryAtFrom(res.headers.get('retry-after'), deps.now()));
  }
  if (res.status === 401 || res.status === 403) {
    return problemReport('codex', now, 'rejected', `로그인이 거절됐습니다. ${RENEW} 계속되면 codex에서 다시 로그인하세요.`);
  }
  if (!res.ok) return problemReport('codex', now, 'error', `사용량 서버가 응답하지 않았습니다(${res.status}).`);
  const body = await res.text();
  // A challenge page instead of JSON.
  const usage = body.trimStart().startsWith('<') ? null : parseJson(body);
  if (!usage) return problemReport('codex', now, 'error', '사용량 응답을 읽지 못했습니다.');

  const plan = planName(str(usage.plan_type) ?? claimPlan);
  const email = str(usage.email) ?? claimEmail;
  const windows = [
    ...rateWindows(obj(usage.rate_limit), null, now),
    ...(Array.isArray(usage.additional_rate_limits) ? usage.additional_rate_limits : []).flatMap((raw) => {
      const l = obj(raw);
      const name = str(l?.limit_name) ?? str(l?.metered_feature);
      return name ? rateWindows(obj(l?.rate_limit), name, now) : [];
    }),
    ...rateWindows(obj(usage.code_review_rate_limit), '코드 리뷰', now),
  ];
  return {
    tool: 'codex',
    fetchedAt: new Date(now).toISOString(),
    ok: true,
    ...(email ? { account: email } : {}),
    ...(plan ? { plan } : {}),
    windows,
    notes: creditNotes(obj(usage.credits)),
  };
}

function signedOut(now: number): UsageReport {
  return problemReport('codex', now, 'signed-out', '이 PC에 Codex 로그인이 없습니다. codex에서 ChatGPT로 로그인하면 보입니다.');
}

function apiKey(now: number): UsageReport {
  return problemReport('codex', now, 'api-key', 'API 키로 로그인해 구독 사용량이 없습니다.');
}

/** No auth.json: codex may keep its login elsewhere (config.toml
 *  `cli_auth_credentials_store`). The OS keyring is not read here. */
async function noLoginFile(deps: CodexUsageDeps, now: number): Promise<UsageReport> {
  const config = await deps.readText(join(codexHome(deps.env, deps.home), 'config.toml')).catch(() => null);
  const store = codexCredentialStore(config);
  if (store === 'keyring' || store === 'auto') {
    return problemReport('codex', now, 'unsupported', 'Codex 로그인이 Windows 자격 증명(키링)에 있어 읽지 않습니다. auth.json에 저장한 로그인만 읽습니다.');
  }
  if (store === 'ephemeral') {
    return problemReport('codex', now, 'unsupported', 'Codex가 로그인을 저장하지 않게 설정되어 있어 사용량을 볼 수 없습니다.');
  }
  return str(deps.env.OPENAI_API_KEY) ? apiKey(now) : signedOut(now);
}

/** config.toml's top-level `cli_auth_credentials_store` ("file", "keyring",
 *  "auto", "ephemeral"), lower-cased; null when not set. */
export function codexCredentialStore(toml: string | null): string | null {
  if (!toml) return null;
  for (const line of toml.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('[')) break; // a table starts: no more top-level keys
    const m = /^cli_auth_credentials_store\s*=\s*["']([^"']*)["']/.exec(t);
    if (m) return m[1]!.trim().toLowerCase();
  }
  return null;
}

/** primary / secondary of one rate limit, named by their length. */
export function rateWindows(limit: Record<string, unknown> | null, scope: string | null, now: number): UsageWindow[] {
  if (!limit) return [];
  const out: UsageWindow[] = [];
  for (const slot of ['primary_window', 'secondary_window'] as const) {
    const w = obj(limit[slot]);
    if (!w) continue;
    const secs = num(w.limit_window_seconds);
    const durationSec = secs !== null && secs > 0 ? secs : null;
    const base = durationSec === 5 * 3600 ? 'five_hour' : durationSec === 7 * 86400 ? 'weekly' : slot.replace('_window', '');
    // reset_at 0 is a window not started; a value a Date can't hold is left
    // out rather than failing every other row.
    const resetAt = num(w.reset_at);
    const after = num(w.reset_after_seconds);
    const resetsAt = (resetAt !== null && resetAt > 0 ? isoTime(resetAt * 1000) : null)
      ?? (after !== null && after > 0 ? isoTime(now + after * 1000) : null);
    const name = windowName(durationSec);
    out.push({
      id: scope ? `${scope}:${base}` : base,
      label: scope ? `${scope} · ${name}` : name,
      usedPct: num(w.used_percent),
      resetsAt,
      durationSec,
    });
  }
  return out;
}

function creditNotes(credits: Record<string, unknown> | null): string[] {
  if (!credits) return [];
  if (credits.unlimited === true) return ['크레딧 무제한'];
  const balance = num(credits.balance);
  return balance !== null && balance > 0 ? [`크레딧 ${balance}`] : [];
}

/** "plus" → "Plus". */
function planName(raw: string | null): string | undefined {
  if (!raw) return undefined;
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/** A JWT's claims, decoded here; nothing is verified or sent anywhere. */
export function jwtClaims(token: string | null): Record<string, unknown> | null {
  const payload = token?.split('.')[1];
  if (!payload) return null;
  try { return obj(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))); } catch { return null; }
}
