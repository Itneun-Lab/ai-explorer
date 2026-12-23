import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drainRelay, parseRelayRequest, RELAY_MAX_AGE_MS, relayDir, watchRelay, writeRelayRequest, type RelayRequest } from './launchRelay';

let root: string;
let dir: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'aie-relay-')); dir = relayDir(root); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('parseRelayRequest', () => {
  const now = 1_000_000;
  it('accepts a fresh, well-formed request', () => {
    expect(parseRelayRequest(JSON.stringify({ cwd: 'D:\\p', tool: 'claude', quit: false, ts: now - 500 }), now))
      .toEqual({ cwd: 'D:\\p', tool: 'claude', quit: false, ts: now - 500 });
  });
  it('drops expired, future-dated and malformed requests', () => {
    const ok = { cwd: null, tool: null, quit: true };
    expect(parseRelayRequest(JSON.stringify({ ...ok, ts: now - RELAY_MAX_AGE_MS - 1 }), now)).toBeNull();
    expect(parseRelayRequest(JSON.stringify({ ...ok, ts: now + 60_000 }), now)).toBeNull();
    expect(parseRelayRequest(JSON.stringify({ ...ok, quit: 'yes', ts: now }), now)).toBeNull();
    expect(parseRelayRequest(JSON.stringify({ ...ok, cwd: 5, ts: now }), now)).toBeNull();
    expect(parseRelayRequest('{ broken', now)).toBeNull();
  });
});

describe('drainRelay', () => {
  it('returns fresh requests oldest first and deletes every file', () => {
    const now = Date.now();
    writeRelayRequest(dir, { cwd: 'B', tool: null, quit: false }, now - 100);
    writeRelayRequest(dir, { cwd: 'A', tool: 'codex', quit: false }, now - 200);
    writeRelayRequest(dir, { cwd: null, tool: null, quit: true }, now - RELAY_MAX_AGE_MS - 5_000); // stale --quit
    const got = drainRelay(dir, now);
    expect(got.map((r) => r.cwd)).toEqual(['A', 'B']);
    expect(got.some((r) => r.quit)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('leaves a fresh temp file for its writer, removes an abandoned one', () => {
    const now = Date.now();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${now}-1-a.tmp`), '{');
    writeFileSync(join(dir, `${now - RELAY_MAX_AGE_MS - 1}-1-b.tmp`), '{');
    expect(drainRelay(dir, now)).toEqual([]);
    expect(readdirSync(dir)).toEqual([`${now}-1-a.tmp`]);
  });

  it('is empty when the folder does not exist', () => {
    expect(drainRelay(join(root, 'nope'))).toEqual([]);
  });
});

describe('watchRelay', () => {
  it('drops leftovers at start and delivers requests written later', async () => {
    writeRelayRequest(dir, { cwd: null, tool: null, quit: true }, Date.now() - RELAY_MAX_AGE_MS - 1_000);
    const seen: RelayRequest[] = [];
    const stop = watchRelay(dir, (r) => seen.push(r));
    try {
      expect(seen).toEqual([]);
      writeRelayRequest(dir, { cwd: 'D:\\work', tool: 'claude', quit: false });
      const t = Date.now();
      while (seen.length === 0 && Date.now() - t < 4_000) await new Promise((r) => setTimeout(r, 50));
      expect(seen.map((r) => [r.cwd, r.tool, r.quit])).toEqual([['D:\\work', 'claude', false]]);
      expect(existsSync(dir) && readdirSync(dir).length).toBe(0);
    } finally {
      stop();
    }
  });
});
