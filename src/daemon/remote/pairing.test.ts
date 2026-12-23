import { describe, it, expect } from 'vitest';
import { PairingCodes, CODE_TTL_MS, MAX_WRONG, newToken, hashToken, sameHash } from './pairing.js';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

describe('pairing codes', () => {
  it('issues a 6-digit code valid for 5 minutes and redeems it once', () => {
    const c = clock();
    const p = new PairingCodes(c.now, () => 42);
    const { code, expiresAt } = p.issue();
    expect(code).toBe('000042');
    expect(expiresAt).toBe(c.now() + CODE_TTL_MS);
    expect(p.redeem('000042')).toBe('ok');
    expect(p.redeem('000042')).toBe('none');
    expect(p.current()).toBeNull();
  });

  it('expires after 5 minutes', () => {
    const c = clock();
    const p = new PairingCodes(c.now, () => 123456);
    p.issue();
    c.advance(CODE_TTL_MS - 1);
    expect(p.current()).not.toBeNull();
    c.advance(1);
    expect(p.current()).toBeNull();
    expect(p.redeem('123456')).toBe('expired');
  });

  it('voids the code after 5 wrong tries, even if the 6th is right', () => {
    const p = new PairingCodes(clock().now, () => 111111);
    p.issue();
    for (let i = 0; i < MAX_WRONG - 1; i++) expect(p.redeem('222222')).toBe('wrong');
    expect(p.redeem('222222')).toBe('locked');
    expect(p.redeem('111111')).toBe('none');
  });

  it('a new code replaces the old one', () => {
    let n = 1;
    const p = new PairingCodes(clock().now, () => n++);
    p.issue();
    p.issue();
    expect(p.redeem('000001')).toBe('wrong');
    expect(p.redeem('000002')).toBe('ok');
  });

  it('nothing to redeem when no code was issued; malformed input is wrong, not a crash', () => {
    const p = new PairingCodes(clock().now, () => 5);
    expect(p.redeem('000005')).toBe('none');
    p.issue();
    expect(p.redeem('12')).toBe('wrong');
    expect(p.redeem('abcdef')).toBe('wrong');
    expect(p.redeem('0000050')).toBe('wrong');
  });

  it('clear() drops the code', () => {
    const p = new PairingCodes(clock().now, () => 7);
    p.issue();
    p.clear();
    expect(p.redeem('000007')).toBe('none');
  });
});

describe('device tokens', () => {
  it('are 32 random bytes in base64url, stored only as a SHA-256 hash', () => {
    const a = newToken();
    const b = newToken();
    expect(Buffer.from(a, 'base64url').length).toBe(32);
    expect(a).not.toBe(b);
    expect(hashToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(a)).not.toContain(a);
    expect(sameHash(hashToken(a), hashToken(a))).toBe(true);
    expect(sameHash(hashToken(a), hashToken(b))).toBe(false);
    expect(sameHash(hashToken(a), 'short')).toBe(false);
  });
});
