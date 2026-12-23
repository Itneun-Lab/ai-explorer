import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RemoteStore, RemoteStoreError, IDLE_LIMIT_MS } from './remoteStore.js';

let dir: string;
let file: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'aie-remote-')); file = join(dir, 'remote-web.json'); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const sub = { endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } };

describe('RemoteStore', () => {
  it('does not touch the disk until opened', () => {
    new RemoteStore(file, () => 1);
    expect(existsSync(file)).toBe(false);
  });

  it('creates the file with VAPID keys and no devices on first open', async () => {
    const s = new RemoteStore(file, () => 1);
    s.open();
    const raw = JSON.parse(await readFile(file, 'utf8'));
    expect(raw.version).toBe(1);
    expect(raw.devices).toEqual([]);
    expect(typeof raw.vapid.publicKey).toBe('string');
    expect(typeof raw.vapid.privateKey).toBe('string');
    const again = new RemoteStore(file, () => 1);
    again.open();
    expect(again.vapid().publicKey).toBe(raw.vapid.publicKey);
  });

  it('adds, finds by token hash, lists without the hash, and removes devices', () => {
    let t = 100;
    const s = new RemoteStore(file, () => t);
    s.open();
    const d = s.addDevice('  내 휴대폰  ', 'h1');
    expect(d.name).toBe('내 휴대폰');
    expect(s.findByTokenHash('h1')?.id).toBe(d.id);
    expect(s.findByTokenHash('nope')).toBeNull();
    const listed = s.list();
    expect(listed).toEqual([{ id: d.id, name: '내 휴대폰', createdAt: 100, lastSeenAt: null, push: false }]);
    expect(JSON.stringify(listed)).not.toContain('h1');
    t = 200;
    expect(s.remove(d.id)).toBe(true);
    expect(s.remove(d.id)).toBe(false);
    expect(s.findByTokenHash('h1')).toBeNull();
    const reread = new RemoteStore(file, () => 1);
    reread.open();
    expect(reread.list()).toEqual([]);
  });

  it('a remove that cannot be saved leaves the device in place, in memory as on disk', async () => {
    const s = new RemoteStore(file, () => 1);
    s.open();
    const d = s.addDevice('휴대폰', 'h1');
    await mkdir(`${file}.tmp`); // the save's temp file cannot be written
    expect(() => s.remove(d.id)).toThrow();
    expect(s.get(d.id)).not.toBeNull();
    expect(s.findByTokenHash('h1')?.id).toBe(d.id);
    await rm(`${file}.tmp`, { recursive: true });
    expect(s.remove(d.id)).toBe(true);
    expect(s.get(d.id)).toBeNull();
    const reread = new RemoteStore(file, () => 1);
    reread.open();
    expect(reread.list()).toEqual([]);
  });

  it('an addDevice that cannot be saved leaves no device behind, in memory or on disk', async () => {
    const s = new RemoteStore(file, () => 1);
    s.open();
    await mkdir(`${file}.tmp`); // the save's temp file cannot be written
    expect(() => s.addDevice('휴대폰', 'h1')).toThrow();
    expect(s.list()).toEqual([]);
    expect(s.findByTokenHash('h1')).toBeNull();
    await rm(`${file}.tmp`, { recursive: true });
    const d = s.addDevice('휴대폰', 'h1');
    expect(s.findByTokenHash('h1')?.id).toBe(d.id);
    const reread = new RemoteStore(file, () => 1);
    reread.open();
    expect(reread.list().map((x) => x.id)).toEqual([d.id]);
  });

  it('a setPush that cannot be saved keeps the old subscription, in memory as on disk', async () => {
    const s = new RemoteStore(file, () => 1);
    s.open();
    const d = s.addDevice('p', 'h');
    await mkdir(`${file}.tmp`);
    expect(() => s.setPush(d.id, sub)).toThrow();
    expect(s.list()[0]?.push).toBe(false);
    expect(s.pushTargets()).toEqual([]);
    await rm(`${file}.tmp`, { recursive: true });
    s.setPush(d.id, sub);
    expect(s.pushTargets()).toEqual([{ id: d.id, push: sub }]);
    const reread = new RemoteStore(file, () => 1);
    reread.open();
    expect(reread.pushTargets()).toEqual([{ id: d.id, push: sub }]);
  });

  it('names are trimmed, capped at 40 characters, and never empty', () => {
    const s = new RemoteStore(file, () => 1);
    s.open();
    expect(s.addDevice('', 'a').name).toBe('기기');
    expect(s.addDevice('x'.repeat(100), 'b').name).toHaveLength(40);
  });

  it('keeps a push subscription per device and drops it on request', () => {
    const s = new RemoteStore(file, () => 1);
    s.open();
    const d = s.addDevice('p', 'h');
    s.setPush(d.id, sub);
    expect(s.list()[0]?.push).toBe(true);
    expect(s.pushTargets()).toEqual([{ id: d.id, push: sub }]);
    s.setPush(d.id, null);
    expect(s.pushTargets()).toEqual([]);
  });

  it('records the last visit, writing at most once a minute', async () => {
    let t = 0;
    const s = new RemoteStore(file, () => t);
    s.open();
    const d = s.addDevice('p', 'h');
    t = 1000;
    s.touch(d.id);
    expect(JSON.parse(await readFile(file, 'utf8')).devices[0].lastSeenAt).toBe(1000);
    t = 30_000;
    s.touch(d.id);
    expect(s.list()[0]?.lastSeenAt).toBe(30_000);
    expect(JSON.parse(await readFile(file, 'utf8')).devices[0].lastSeenAt).toBe(1000);
    t = 61_001;
    s.touch(d.id);
    expect(JSON.parse(await readFile(file, 'utf8')).devices[0].lastSeenAt).toBe(61_001);
  });

  it('an unreadable file stops it from opening and is left in place', async () => {
    await writeFile(file, '{ not json');
    const s = new RemoteStore(file, () => 1);
    expect(() => s.open()).toThrow(RemoteStoreError);
    expect(await readFile(file, 'utf8')).toBe('{ not json');
  });

  it('a file of the wrong shape is refused too', async () => {
    await writeFile(file, JSON.stringify({ version: 1, devices: 'x' }));
    expect(() => new RemoteStore(file, () => 1).open()).toThrow(RemoteStoreError);
  });
});

describe('RemoteStore idle devices', () => {
  const DAY = 24 * 3600 * 1000;
  const fileDevices = async (): Promise<{ id: string }[]> => JSON.parse(await readFile(file, 'utf8')).devices;

  it('the limit is 90 days', () => {
    expect(IDLE_LIMIT_MS).toBe(90 * DAY);
  });

  it('refuses and lists no more a device unused for over 90 days', async () => {
    let t = 1000;
    const s = new RemoteStore(file, () => t);
    s.open();
    const d = s.addDevice('옛 휴대폰', 'h1');
    t = 2000;
    s.touch(d.id);
    t = 2000 + IDLE_LIMIT_MS; // exactly 90 days: still in use
    expect(s.findByTokenHash('h1')?.id).toBe(d.id);
    const keep = s.addDevice('새 휴대폰', 'h2');
    t += 1;
    s.touch(keep.id); // the other one is used
    expect(s.findByTokenHash('h1')).toBeNull();
    expect(s.get(d.id)).toBeNull();
    expect(s.list().map((x) => x.id)).toEqual([keep.id]);
    expect(s.findByTokenHash('h2')?.id).toBe(keep.id);
  });

  it('counts from createdAt when it was never used', async () => {
    let t = 5000;
    const s = new RemoteStore(file, () => t);
    s.open();
    s.addDevice('never opened', 'h');
    t = 5000 + IDLE_LIMIT_MS;
    expect(s.findByTokenHash('h')).not.toBeNull();
    t += 1;
    expect(s.findByTokenHash('h')).toBeNull();
  });

  it('a device that keeps being used is never released, however old it is', () => {
    let t = 0;
    const s = new RemoteStore(file, () => t);
    s.open();
    const d = s.addDevice('daily', 'h');
    for (let i = 0; i < 40; i++) {
      t += 80 * DAY;
      expect(s.findByTokenHash('h')?.id).toBe(d.id);
      s.touch(d.id);
    }
  });

  it('a device with only a push subscription (never opened) is released too, and gets no notices', async () => {
    let t = 0;
    const s = new RemoteStore(file, () => t);
    s.open();
    const d = s.addDevice('push only', 'h');
    s.setPush(d.id, sub);
    expect(s.pushTargets()).toHaveLength(1);
    t = IDLE_LIMIT_MS + 1;
    expect(s.pushTargets()).toEqual([]);
  });

  it('a clock that was far ahead for a while loses no pairing, also across a restart', async () => {
    let t = 1000;
    const a = new RemoteStore(file, () => t);
    a.open();
    const d = a.addDevice('p', 'h');
    t = 10 * IDLE_LIMIT_MS;
    expect(a.findByTokenHash('h')).toBeNull();
    a.addDevice('paired meanwhile', 'h2'); // writes the file
    expect((await fileDevices()).map((x) => x.id)).toContain(d.id);
    const b = new RemoteStore(file, () => t);
    b.open();
    expect(b.get(d.id)).toBeNull();
    t = 2000;
    expect(b.findByTokenHash('h')?.id).toBe(d.id);
  });

  it('a lastSeenAt in the future (the clock went back) keeps the device', async () => {
    let t = 10 * DAY;
    const s = new RemoteStore(file, () => t);
    s.open();
    const d = s.addDevice('p', 'h');
    s.touch(d.id);
    t = 1000; // the clock jumped back by a long way
    expect(s.findByTokenHash('h')?.id).toBe(d.id);
    expect(s.list()).toHaveLength(1);
    // and the next use corrects it, in memory and on disk (the write is not held back by the old time)
    s.touch(d.id);
    expect(s.list()[0]?.lastSeenAt).toBe(1000);
    expect(JSON.parse(await readFile(file, 'utf8')).devices[0].lastSeenAt).toBe(1000);
  });

  it('a createdAt that is not a number cannot expire a device', async () => {
    const s = new RemoteStore(file, () => 1);
    s.open();
    s.addDevice('p', 'h');
    const raw = JSON.parse(await readFile(file, 'utf8'));
    delete raw.devices[0].createdAt;
    await writeFile(file, JSON.stringify(raw));
    const again = new RemoteStore(file, () => 10 * IDLE_LIMIT_MS);
    again.open();
    expect(again.findByTokenHash('h')).not.toBeNull();
  });

  it('touch can write at a longer interval (open sockets), never more often than asked', async () => {
    let t = 0;
    const s = new RemoteStore(file, () => t);
    s.open();
    const d = s.addDevice('p', 'h');
    t = 1000;
    s.touch(d.id, 3_600_000);
    expect(JSON.parse(await readFile(file, 'utf8')).devices[0].lastSeenAt).toBe(1000);
    t = 1000 + 61_000;
    s.touch(d.id, 3_600_000);
    expect(s.list()[0]?.lastSeenAt).toBe(62_000);
    expect(JSON.parse(await readFile(file, 'utf8')).devices[0].lastSeenAt).toBe(1000);
    t = 1000 + 3_600_001;
    s.touch(d.id, 3_600_000);
    expect(JSON.parse(await readFile(file, 'utf8')).devices[0].lastSeenAt).toBe(3_601_001);
  });
});
