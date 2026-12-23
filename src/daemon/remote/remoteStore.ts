/**
 * remote-web.json in the data folder: paired devices (token hashes only) and
 * the VAPID key pair. Created the first time the remote web is turned on;
 * never read or written while it is off. A file it cannot read is left as
 * it is and keeps the remote web off.
 */
import type { RemoteDeviceView as DeviceView } from '../../shared/api.js';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { generateVapidKeys, type PushSubscriptionLike, type VapidKeys } from './webPush.js';
import { sameHash } from './pairing.js';
export type { RemoteDeviceView as DeviceView } from '../../shared/api.js';

export interface RemoteDevice {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number | null;
  push: PushSubscriptionLike | null;
}

interface FileShape { version: 1; vapid: VapidKeys; devices: RemoteDevice[] }

export class RemoteStoreError extends Error {}

const TOUCH_WRITE_MS = 60_000;
/** A device not used for this long is released: refused and not listed. */
export const IDLE_LIMIT_MS = 90 * 24 * 3600 * 1000;
const NAME_MAX = 40;

export class RemoteStore {
  private data: FileShape | null = null;
  private lastTouchWrite = new Map<string, number>();

  constructor(private readonly file: string, private readonly now: () => number = Date.now) {}

  open(): void {
    if (this.data) return;
    if (!existsSync(this.file)) {
      this.data = { version: 1, vapid: generateVapidKeys(), devices: [] };
      this.save();
      return;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(this.file, 'utf8')); }
    catch (e) { throw new RemoteStoreError(`원격 웹 파일을 읽지 못했습니다: ${(e as Error).message}`); }
    if (!isShape(parsed)) throw new RemoteStoreError('원격 웹 파일의 형식이 맞지 않습니다');
    this.data = parsed;
  }

  vapid(): VapidKeys { return this.d().vapid; }

  addDevice(name: string, tokenHash: string): RemoteDevice {
    const clean = name.trim().slice(0, NAME_MAX) || '기기';
    const dev: RemoteDevice = { id: randomUUID(), name: clean, tokenHash, createdAt: this.now(), lastSeenAt: null, push: null };
    // Saved first: a failed save throws with no device here, in memory as on
    // disk (a device nobody holds a token for would otherwise be listed).
    const data = this.d();
    this.save({ ...data, devices: [...data.devices, dev] });
    data.devices.push(dev);
    return dev;
  }

  findByTokenHash(hash: string): RemoteDevice | null {
    // Every device is compared, in constant time each: no early exit on a match.
    let found: RemoteDevice | null = null;
    for (const x of this.live()) if (sameHash(x.tokenHash, hash) && !found) found = x;
    return found;
  }

  get(id: string): RemoteDevice | null { return this.live().find((x) => x.id === id) ?? null; }

  list(): DeviceView[] {
    return this.live().map((x) => ({ id: x.id, name: x.name, createdAt: x.createdAt, lastSeenAt: x.lastSeenAt, push: x.push !== null }));
  }

  remove(id: string): boolean {
    const data = this.d();
    if (!data.devices.some((x) => x.id === id)) return false;
    // Saved first: a failed save throws with the device still here, in memory
    // as on disk (it would otherwise come back on the next start, unkicked).
    const next = { ...data, devices: data.devices.filter((x) => x.id !== id) };
    this.save(next);
    this.data = next;
    this.lastTouchWrite.delete(id);
    return true;
  }

  /**
   * Records a use. The file is written at most once per `writeEveryMs` (a
   * clock that went back counts as long enough: the old time is replaced).
   */
  touch(id: string, writeEveryMs = TOUCH_WRITE_MS): void {
    // Not through live(): a device that is using a socket now is in use.
    const dev = this.d().devices.find((x) => x.id === id);
    if (!dev) return;
    const t = this.now();
    dev.lastSeenAt = t;
    const last = this.lastTouchWrite.get(id);
    if (last === undefined || t < last || t - last > writeEveryMs) {
      this.lastTouchWrite.set(id, t);
      this.save();
    }
  }

  setPush(id: string, push: PushSubscriptionLike | null): void {
    const dev = this.get(id);
    if (!dev) return;
    // Saved first, then set on the same object (requests hold it).
    const data = this.d();
    this.save({ ...data, devices: data.devices.map((x) => (x === dev ? { ...x, push } : x)) });
    dev.push = push;
  }

  pushTargets(): { id: string; push: PushSubscriptionLike }[] {
    return this.live().filter((x) => x.push).map((x) => ({ id: x.id, push: x.push as PushSubscriptionLike }));
  }

  /** Idle past the limit: counted from lastSeenAt, else createdAt. A time in
   *  the future (the clock went back) or a missing one never counts as idle. */
  private idle(dev: RemoteDevice, t: number): boolean {
    const last = typeof dev.lastSeenAt === 'number' && Number.isFinite(dev.lastSeenAt) ? dev.lastSeenAt : dev.createdAt;
    if (typeof last !== 'number' || !Number.isFinite(last)) return false;
    return t - last > IDLE_LIMIT_MS;
  }

  /** The devices still in use. Idle ones are refused and not listed, but stay
   *  in the file: a PC clock that was wrong for a while must not undo a
   *  pairing for good. */
  private live(): RemoteDevice[] {
    const t = this.now();
    return this.d().devices.filter((x) => !this.idle(x, t));
  }

  private d(): FileShape {
    if (!this.data) throw new RemoteStoreError('원격 웹 파일이 열려 있지 않습니다');
    return this.data;
  }

  private save(data: FileShape | null = this.data): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    renameSync(tmp, this.file);
  }
}

function isShape(v: unknown): v is FileShape {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  const vap = o.vapid as Record<string, unknown> | undefined;
  return o.version === 1 && Array.isArray(o.devices)
    && !!vap && typeof vap.publicKey === 'string' && typeof vap.privateKey === 'string'
    && o.devices.every((d) => !!d && typeof (d as RemoteDevice).id === 'string' && typeof (d as RemoteDevice).tokenHash === 'string');
}
