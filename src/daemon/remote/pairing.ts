/**
 * Device pairing: a 6-digit code shown in the desktop settings (memory only,
 * 5 minutes, one use, void after 5 wrong tries) is traded for a device token.
 * The token goes to the device as a cookie; only its SHA-256 is kept.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export const CODE_TTL_MS = 5 * 60_000;
export const MAX_WRONG = 5;

export type RedeemResult = 'ok' | 'wrong' | 'locked' | 'expired' | 'none';

interface Live { code: string; expiresAt: number; wrong: number }

export class PairingCodes {
  private live: Live | null = null;

  constructor(private readonly now: () => number = Date.now,
              private readonly rand: () => number = () => randomInt(0, 1_000_000)) {}

  issue(): { code: string; expiresAt: number } {
    const code = String(this.rand() % 1_000_000).padStart(6, '0');
    this.live = { code, expiresAt: this.now() + CODE_TTL_MS, wrong: 0 };
    return { code, expiresAt: this.live.expiresAt };
  }

  current(): { code: string; expiresAt: number } | null {
    if (!this.live || this.now() >= this.live.expiresAt) return null;
    return { code: this.live.code, expiresAt: this.live.expiresAt };
  }

  redeem(input: string): RedeemResult {
    const l = this.live;
    if (!l) return 'none';
    if (this.now() >= l.expiresAt) { this.live = null; return 'expired'; }
    const given = Buffer.from(String(input));
    const want = Buffer.from(l.code);
    if (given.length === want.length && timingSafeEqual(given, want)) { this.live = null; return 'ok'; }
    l.wrong += 1;
    if (l.wrong >= MAX_WRONG) { this.live = null; return 'locked'; }
    return 'wrong';
  }

  clear(): void { this.live = null; }
}

export function newToken(): string { return randomBytes(32).toString('base64url'); }

export function hashToken(token: string): string { return createHash('sha256').update(token).digest('hex'); }

export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
