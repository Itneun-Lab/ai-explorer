/**
 * The remote web's on/off switch, its notices, and the daemon parts its
 * server reaches (design: docs/superpowers/specs/2026-12-10-remote-web-design.md).
 *
 * Off (the default) is nothing at all: remote-web.json is neither read nor
 * made, no port, no timer, no SessionManager subscription, no Fastify
 * instance. `init()` at daemon start does something only when the setting is
 * on, and never fails the start.
 *
 * On: remote-web.json is opened, a fresh remote server (server.ts) listens
 * on 127.0.0.1:<port>, work-state changes become phone notices (notifier.ts),
 * and a 5-second tick sends held notices and re-sends the tab list when it
 * changed without an event (the 2-minute typing window, typing at the PC).
 *
 * init/setEnabled/setPort/shutdown run one at a time (a queue), so a double
 * toggle or a quit during a listen cannot leave a port or a timer behind.
 */
import type { RemoteStatus } from '../../shared/api.js';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { Config, type ConfigData } from '../config/Config.js';
import type { CliState } from '../session/SessionManager.js';
import type { ScreenStep } from '../session/lastScreen.js';
import type { WorkInfo, WorkState } from '../session/workState.js';
import type { SessionEvent, SessionRow, TabGroupRow } from '../types/session.js';
import { pushEndpointAllowed } from './guards.js';
import { RemoteNotifier, type MarkKind, type NoticePayload } from './notifier.js';
import { PairingCodes } from './pairing.js';
import { RemoteStore, type DeviceView } from './remoteStore.js';
import { makeScreenWatcher, type WatchScreen } from './screenStream.js';
import { buildRemoteServer } from './server.js';
import { answerBytes, draftIsOwn, keyBlock, keyBytes, listTabs, tabName, workAtOf, type RemoteKey, type RemoteTab, type TabAccessDeps } from './tabAccess.js';
import { REMOTE_DEFAULT_PORT, type RemoteHost } from './types.js';
import { MAX_PAYLOAD, pushRequest, sendPushRequest, type PushRequest, type PushSubscriptionLike } from './webPush.js';
export type { RemoteStatus } from '../../shared/api.js';

/** The SessionManager parts used (SessionManager fits; tests fake it). */
export interface RemoteSessions {
  list(): SessionRow[];
  get(id: string): SessionRow | null;
  workInfo(id: string): WorkInfo | null;
  cliState(id: string): CliState | null;
  lastKeyedAt(id: string): number | null;
  hasDraft(id: string): boolean;
  write(id: string, data: string): void;
  subscribe(id: string, listener: (e: SessionEvent) => void): () => void;
  readTail(id: string, maxBytes: number): { events: SessionEvent[]; complete: boolean } | null;
  lastScreen(id: string): ScreenStep[] | null;
  onWorkState(cb: (sid: string, info: WorkInfo | null) => void): () => void;
  onMutation(cb: () => void): () => void;
}

/** The ScheduleService parts used. */
export interface RemoteSchedules {
  outsideBlock(id: string, ownKeysAt: number | null): string | null;
  holdOf(id: string): 'using' | 'watching' | null;
  deliverOutside(id: string, text: string, ownKeysAt: number | null): Promise<{ ok: true } | { ok: false; reason: string }>;
}

export interface RemoteWebDeps {
  /** The data root: remote-web.json goes beside config.json. */
  root: string;
  /** The live config (read on call; updated in step with each save). */
  config: ConfigData;
  configPath: string;
  sm: RemoteSessions;
  schedules: RemoteSchedules;
  /** `closedAt` (그룹 닫기) keeps a closed group and its tabs off the tab list. */
  groups(): (Pick<TabGroupRow, 'id' | 'name' | 'layout' | 'sortOrder'> & Partial<Pick<TabGroupRow, 'closedAt'>>)[];
  /** groupView.isVisible: the tab is on the desktop's screen. */
  isVisible(id: string): boolean;
  /** Electron only. Absent: the PC counts as not in use. */
  host?: RemoteHost;
  win32Input: boolean;
  now?: () => number;
  /** The built remote web app. Absent: the bundled one (findRemoteDist), looked up when turned on. */
  staticDir?: string | null;
  /** Tests: a fake push service. Default: sendPushRequest (https). */
  sendPush?: (r: PushRequest, timeoutMs: number) => Promise<number>;
  /** Default '127.0.0.1'. */
  listenHost?: string;
  /** How long closing the server may wait for open connections before they are cut. Default 1500 ms. */
  closeCapMs?: number;
}

/** newCode() while off (the route answers 409 { error: 'off' }). */
export class RemoteOffError extends Error {
  constructor() { super('the remote web is off'); }
}

export const REMOTE_FILE = 'remote-web.json';
const TICK_MS = 5000;
const CLOSE_CAP_MS = 1500;
/** After cutting what was left open. */
const FORCE_WAIT_MS = 500;
const PUSH_TIMEOUT_MS = 10_000;
const NOTICE_TTL_S = 12 * 3600;

const R_STORE = '원격 웹 설정 파일을 읽지 못했습니다';
const R_SAVE = '설정을 저장하지 못했습니다';
const R_OFF = '원격 웹이 꺼져 있습니다';
const R_PC_DRAFT = 'PC 입력창에 쓰다 만 글이 있습니다';
const R_BAD_ANSWER = '승인·질문에는 번호 같은 한 글자만 보낼 수 있습니다';
const R_NO_SUB = '이 기기는 알림을 등록하지 않았습니다';
const R_EXPIRED = '알림 등록이 만료되었습니다. 알림 받기를 다시 누르세요';
const R_UNREACHABLE = '푸시 서비스에 연결하지 못했습니다';
const portBusy = (port: number): string => `포트 ${port}을 다른 프로그램이 쓰고 있습니다`;
const portFailed = (port: number, code: string | undefined): string =>
  code ? `포트 ${port}을 열지 못했습니다(${code})` : `포트 ${port}을 열지 못했습니다`;

const TEST_NOTICE: NoticePayload = { title: 'AI Explorer', body: '시험 알림입니다', tabId: null, tag: 'test' };

export function isRemotePort(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1024 && n <= 65535;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
/** Like WEB_DIST in http/server.ts: next to the Electron bundle
 *  (build/electron/remote, copied by electron.vite.config.ts), or the dev
 *  build (build/remote) when running from source. */
const REMOTE_DIST_CANDIDATES = [
  join(__dirname, '..', 'remote'),
  join(__dirname, '..', '..', '..', 'build', 'remote'),
];

/** The first folder holding index.html, or null. */
export function pickRemoteDist(candidates: readonly string[]): string | null {
  return candidates.find((p) => existsSync(join(p, 'index.html'))) ?? null;
}

export function findRemoteDist(): string | null { return pickRemoteDist(REMOTE_DIST_CANDIDATES); }

/** The notice as the push body, its text shortened to fit one push record. */
function encodeNotice(p: NoticePayload): Buffer {
  let body = p.body;
  for (;;) {
    const buf = Buffer.from(JSON.stringify({ ...p, body }), 'utf8');
    if (buf.length <= MAX_PAYLOAD || body === '') return buf;
    const keep = Math.floor(body.length * 0.8);
    body = keep > 1 ? `${body.slice(0, keep - 1)}…` : '';
  }
}

/** Resolves true when `p` settles within `ms`, false otherwise. */
function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    void p.then(() => { clearTimeout(t); resolve(true); }, () => { clearTimeout(t); resolve(true); });
  });
}

interface Running {
  port: number;
  app: FastifyInstance;
  kick(deviceId: string): void;
  store: RemoteStore;
}

type WithWss = { websocketServer?: { clients?: Iterable<{ terminate(): void }> } };

export class RemoteWeb {
  private readonly now: () => number;
  private readonly sendPush: (r: PushRequest, timeoutMs: number) => Promise<number>;
  private readonly closeCapMs: number;
  private readonly codes: PairingCodes;
  private readonly notifier: RemoteNotifier;
  private readonly watchScreen: WatchScreen;

  private running: Running | null = null;
  private error: string | null = null;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();
  private queued = 0;

  // While on only.
  private offs: (() => void)[] = [];
  private timer: NodeJS.Timeout | null = null;
  /** Last (state, since) heard per tab: only a change is news. */
  private readonly lastWork = new Map<string, { state: WorkState; since: number; unfinished: boolean }>();
  /** Each tab's latest work time, kept after the tracker forgets the tab (standby). */
  private readonly workedAt = new Map<string, number>();
  /** The since of each tab's latest mark: the notice is still due while the tab is in that very state. */
  private readonly markSince = new Map<string, number>();
  /** Tabs whose latest mark was looked at on the PC. */
  private readonly seen = new Set<string>();

  /** When the remote web last typed into each tab (keyBlock/outsideBlock leave those keys out). */
  private readonly ownKeys = new Map<string, number>();
  /** Tabs where the remote web pressed a key over a draft the PC typed (an
   *  answer to a question that showed up while the PC user was typing): the
   *  draft stays the PC's until it is gone, so no prompt goes in on top of it. */
  private readonly pcDrafts = new Set<string>();
  private readonly tabListeners = new Set<() => void>();
  /** The tab list as last compared on a tick; null = no listener. */
  private tabSig: string | null = null;

  constructor(private readonly deps: RemoteWebDeps) {
    this.now = deps.now ?? Date.now;
    this.sendPush = deps.sendPush ?? sendPushRequest;
    this.closeCapMs = deps.closeCapMs ?? CLOSE_CAP_MS;
    this.codes = new PairingCodes(this.now);
    this.notifier = new RemoteNotifier({
      pcInUse: () => this.pcInUse(),
      isUnseen: (id, kind) => this.isUnseen(id, kind),
      send: (p) => this.sendNotice(p),
    });
    const sm = deps.sm;
    this.watchScreen = makeScreenWatcher({
      getSession: (id) => sm.get(id),
      subscribe: (id, l) => sm.subscribe(id, l),
      readTail: (id, bytes) => sm.readTail(id, bytes),
      lastScreen: (id) => sm.lastScreen(id),
      onMutation: (cb) => sm.onMutation(cb),
    });
  }

  // ---- switch ------------------------------------------------------------

  /** At daemon start: listens only if the setting is on. Never throws. */
  async init(): Promise<void> {
    if (this.deps.config.remoteWeb?.enabled !== true) return;
    try {
      await this.serial(async () => {
        if (this.closed || this.running) return;
        const r = await this.open(this.configuredPort(), null);
        if (typeof r === 'string') { this.error = r; return; }
        this.attach(r);
        this.error = null;
      });
    } catch (err) {
      // open() answers every expected failure itself; this is the unexpected rest.
      this.error = portFailed(this.configuredPort(), undefined);
      console.error(`[remote] the remote web did not start: ${(err as Error).name}`);
    }
  }

  status(): RemoteStatus {
    const port = this.configuredPort();
    const r = this.running;
    let devices: DeviceView[] = [];
    if (r) {
      try { devices = r.store.list(); } catch { devices = []; }
    }
    return {
      enabled: this.deps.config.remoteWeb?.enabled === true,
      port,
      listening: r !== null,
      error: this.error,
      devices,
      code: r ? this.codes.current() : null,
      serveCommand: `tailscale serve --bg http://127.0.0.1:${port}`,
    };
  }

  /**
   * On: listens, then saves the setting (a port in use or an unreadable file
   * leave it off and unsaved, with the reason in `error`). Off: closes, then
   * saves; nothing is written when it was not on.
   */
  setEnabled(on: boolean): Promise<RemoteStatus> {
    return this.serial(async () => {
      if (this.closed) return this.status();
      if (on) {
        if (this.running) { this.error = null; return this.status(); }
        const port = this.configuredPort();
        const r = await this.open(port, null);
        if (typeof r === 'string') { this.error = r; return this.status(); }
        if (!this.save({ enabled: true, port })) {
          await this.closeApp(r.app);
          this.error = R_SAVE;
          return this.status();
        }
        this.attach(r);
        this.error = null;
        return this.status();
      }
      await this.stop();
      this.error = null;
      if (this.deps.config.remoteWeb?.enabled === true && !this.save({ enabled: false, port: this.configuredPort() })) {
        this.error = R_SAVE;
      }
      return this.status();
    });
  }

  /**
   * While listening: the new port is opened first and the old one closed only
   * once it listens and the setting is saved — a port in use leaves the old
   * server and setting as they were, with the reason in `error`. On in the
   * setting but not listening (its port was busy at start): tries the new
   * port the same way. Off: only saves the port.
   */
  setPort(port: number): Promise<RemoteStatus> {
    if (!isRemotePort(port)) return Promise.reject(new RangeError('the port must be an integer from 1024 to 65535'));
    return this.serial(async () => {
      if (this.closed) return this.status();
      const cur = this.running;
      if (cur) {
        if (port === cur.port) { this.error = null; return this.status(); }
        const r = await this.open(port, cur.store);
        if (typeof r === 'string') { this.error = r; return this.status(); }
        if (!this.save({ enabled: true, port })) {
          await this.closeApp(r.app);
          this.error = R_SAVE;
          return this.status();
        }
        this.running = r;
        this.error = null;
        await this.closeApp(cur.app);
        return this.status();
      }
      if (this.deps.config.remoteWeb?.enabled === true) {
        const r = await this.open(port, null);
        if (typeof r === 'string') { this.error = r; return this.status(); }
        if (!this.save({ enabled: true, port })) {
          await this.closeApp(r.app);
          this.error = R_SAVE;
          return this.status();
        }
        this.attach(r);
        this.error = null;
        return this.status();
      }
      if (port !== this.configuredPort() && !this.save({ enabled: false, port })) {
        this.error = R_SAVE;
        return this.status();
      }
      this.error = null;
      return this.status();
    });
  }

  /** A new pairing code (the previous one stops working). Only while listening. */
  newCode(): RemoteStatus {
    if (!this.running || this.closed) throw new RemoteOffError();
    this.codes.issue();
    return this.status();
  }

  /** Forgets a device and closes its open sockets; null when there is no such device (or it is off). */
  removeDevice(id: string): RemoteStatus | null {
    const r = this.running;
    if (!r || !r.store.remove(id)) return null;
    r.kick(id);
    return this.status();
  }

  /** At daemon quit: closes like turning off but saves nothing. Never throws; about 2 s at most. */
  async shutdown(): Promise<void> {
    if (this.closed && this.running === null && this.queued === 0) return;
    this.closed = true;
    if (this.running === null && this.queued === 0) return;
    const done = this.serial(() => this.stop());
    await within(done, this.closeCapMs + FORCE_WAIT_MS + 200);
  }

  // ---- what the remote server calls --------------------------------------

  listTabs(): RemoteTab[] { return listTabs(this.tabDeps()); }

  async instruct(id: string, text: string): Promise<{ ok: boolean; reason?: string }> {
    if (!this.running) return { ok: false, reason: R_OFF };
    if (this.deps.sm.workInfo(id)?.state === 'input') return this.answer(id, text);
    const own = this.ownKeys.get(id) ?? null;
    if (this.pcDraft(id)) return { ok: false, reason: this.deps.schedules.outsideBlock(id, own) ?? R_PC_DRAFT };
    const r = await this.deps.schedules.deliverOutside(id, text, own);
    return r.ok ? { ok: true } : { ok: false, reason: r.reason };
  }

  key(id: string, key: RemoteKey): { ok: boolean; reason?: string } {
    if (!this.running) return { ok: false, reason: R_OFF };
    const block = keyBlock(this.tabDeps(), id, key);
    if (block !== null) return { ok: false, reason: block };
    this.typeOwn(id, keyBytes(key, this.deps.win32Input));
    return { ok: true };
  }

  /** An answer to the approval or question the tab waits for: typed as is,
   *  under the key rules, one key, no Enter (see answerBytes). */
  private answer(id: string, text: string): { ok: boolean; reason?: string } {
    const block = keyBlock(this.tabDeps(), id);
    if (block !== null) return { ok: false, reason: block };
    const bytes = answerBytes(text);
    if (bytes === null) return { ok: false, reason: R_BAD_ANSWER };
    this.typeOwn(id, bytes);
    return { ok: true };
  }

  /** Writes what the remote web typed and records it as ours. */
  private typeOwn(id: string, bytes: string): void {
    const sm = this.deps.sm;
    const overPcDraft = sm.hasDraft(id) && !draftIsOwn(sm.lastKeyedAt(id), this.ownKeys.get(id) ?? null);
    sm.write(id, bytes);
    // Read back in the daemon's own clock, so this very key counts as ours.
    this.ownKeys.set(id, sm.lastKeyedAt(id) ?? this.now());
    if (overPcDraft) this.pcDrafts.add(id);
  }

  /** See pcDrafts; forgets the tab once its draft is gone. */
  private pcDraft(id: string): boolean {
    if (!this.pcDrafts.has(id)) return false;
    let draft: boolean;
    try { draft = this.deps.sm.hasDraft(id); } catch { draft = true; }
    if (!draft) this.pcDrafts.delete(id);
    return draft;
  }

  onTabsChanged(cb: () => void): () => void {
    this.tabListeners.add(cb);
    if (this.tabSig === null) {
      try { this.tabSig = this.tabSignature(); } catch { this.tabSig = null; }
    }
    return () => {
      this.tabListeners.delete(cb);
      if (this.tabListeners.size === 0) this.tabSig = null;
    };
  }

  /** One device's test notice. */
  async pushTest(deviceId: string): Promise<{ ok: boolean; reason?: string }> {
    const store = this.running?.store;
    let sub: PushSubscriptionLike | null = null;
    try { sub = store?.get(deviceId)?.push ?? null; } catch { sub = null; }
    if (!store || !sub) return { ok: false, reason: R_NO_SUB };
    const req = this.prepare(store, sub, encodeNotice(TEST_NOTICE));
    if (!req) {
      // Not a browser push service, or keys no push service could use: only
      // subscribing again on the phone can fix it.
      this.dropPush(deviceId, sub);
      return { ok: false, reason: R_EXPIRED };
    }
    let status: number;
    try { status = await this.sendPush(req, PUSH_TIMEOUT_MS); } catch { return { ok: false, reason: R_UNREACHABLE }; }
    if (status >= 200 && status < 300) return { ok: true };
    if (status === 404 || status === 410) {
      this.dropPush(deviceId, sub);
      return { ok: false, reason: R_EXPIRED };
    }
    return { ok: false, reason: `푸시 서비스가 거절했습니다(${status})` };
  }

  /** Every 5 s while on (public for tests). Never throws. */
  tick(): void {
    if (!this.running) return;
    try {
      // The PC user looked at a held tab: it is seen, its notice goes nowhere.
      for (const id of this.notifier.heldIds()) {
        if (this.pcInUse() && this.windowFocused() && this.deps.isVisible(id)) this.seen.add(id);
      }
      this.notifier.tick();
    } catch (err) {
      console.error(`[remote] notice check failed: ${(err as Error).name}`);
    }
    try { this.checkTabs(); } catch (err) {
      console.error(`[remote] tab list check failed: ${(err as Error).name}`);
    }
  }

  // ---- inside ------------------------------------------------------------

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    this.queued++;
    const run = this.queue.then(fn, fn).finally(() => { this.queued--; });
    this.queue = run.catch(() => {});
    return run;
  }

  private configuredPort(): number {
    const p = this.deps.config.remoteWeb?.port;
    return isRemotePort(p) ? p : REMOTE_DEFAULT_PORT;
  }

  private save(v: { enabled: boolean; port: number }): boolean {
    try {
      Object.assign(this.deps.config, Config.update(this.deps.configPath, { remoteWeb: v }));
      return true;
    } catch (err) {
      console.error(`[remote] could not save the remote web setting: ${(err as NodeJS.ErrnoException).code ?? 'error'}`);
      return false;
    }
  }

  /** Opens the file (unless given) and a fresh server listening on `port`; the reason as text when it cannot. */
  private async open(port: number, existing: RemoteStore | null): Promise<Running | string> {
    let store = existing;
    if (!store) {
      store = new RemoteStore(join(this.deps.root, REMOTE_FILE), this.now);
      // Its message can quote the file (keys included): not logged.
      try { store.open(); } catch {
        console.error('[remote] remote-web.json could not be read or made; the remote web stays off');
        return R_STORE;
      }
    }
    const staticDir = this.deps.staticDir !== undefined ? this.deps.staticDir : findRemoteDist();
    let built: ReturnType<typeof buildRemoteServer>;
    try {
      built = buildRemoteServer({
        port,
        store,
        codes: this.codes,
        listTabs: () => this.listTabs(),
        watchScreen: this.watchScreen,
        instruct: (id, text) => this.instruct(id, text),
        key: (id, k) => this.key(id, k),
        onTabsChanged: (cb) => this.onTabsChanged(cb),
        pushTest: (id) => this.pushTest(id),
        staticDir,
        now: this.now,
      });
    } catch (err) {
      console.error(`[remote] the remote server could not be made: ${(err as Error).name}`);
      return portFailed(port, undefined);
    }
    try {
      await built.app.listen({ host: this.deps.listenHost ?? '127.0.0.1', port });
    } catch (err) {
      await within(built.app.close(), FORCE_WAIT_MS);
      const code = (err as NodeJS.ErrnoException).code;
      console.error(`[remote] could not listen on port ${port}: ${code ?? 'error'}`);
      return code === 'EADDRINUSE' ? portBusy(port) : portFailed(port, code);
    }
    return { port, app: built.app, kick: built.kick, store };
  }

  private attach(r: Running): void {
    this.running = r;
    const sm = this.deps.sm;
    // What each running tab is in now is old news.
    try {
      for (const row of sm.list()) {
        if (row.status !== 'running') continue;
        const w = sm.workInfo(row.id);
        if (w) this.lastWork.set(row.id, { state: w.state, since: w.since, unfinished: w.unfinished === true });
        const at = w ? workAtOf(w) : null;
        if (at !== null) this.workedAt.set(row.id, at);
      }
    } catch { /* then the first change of each tab counts */ }
    this.offs.push(
      sm.onWorkState((sid, info) => this.onWork(sid, info)),
      sm.onMutation(() => this.fireTabs()),
    );
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  private async stop(): Promise<void> {
    const r = this.running;
    if (!r) return;
    this.running = null;
    for (const off of this.offs.splice(0)) {
      try { off(); } catch { /* already gone */ }
    }
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.codes.clear();
    this.notifier.clear();
    this.lastWork.clear();
    this.workedAt.clear();
    this.markSince.clear();
    this.seen.clear();
    this.tabListeners.clear();
    this.tabSig = null;
    await this.closeApp(r.app);
  }

  /** Closes a server; a connection still open after the cap is cut. */
  private async closeApp(app: FastifyInstance): Promise<void> {
    const closing = app.close();
    if (await within(closing, this.closeCapMs)) return;
    try {
      for (const c of (app as unknown as WithWss).websocketServer?.clients ?? []) {
        try { c.terminate(); } catch { /* gone */ }
      }
    } catch { /* nothing to cut */ }
    try { app.server.closeAllConnections(); } catch { /* older Node */ }
    await within(closing, FORCE_WAIT_MS);
  }

  private pcInUse(): boolean {
    try { return this.deps.host?.pcInUse() ?? false; } catch { return false; }
  }

  private windowFocused(): boolean {
    try { return this.deps.host?.windowFocused() ?? false; } catch { return false; }
  }

  private onWork(id: string, info: WorkInfo | null): void {
    this.fireTabs();
    try {
      if (!info) {
        // Standby / closed: the tracker forgets the tab, the list keeps its time.
        if (!this.deps.sm.get(id)) this.workedAt.delete(id);
        this.lastWork.delete(id);
        this.markSince.delete(id);
        this.seen.delete(id);
        this.ownKeys.delete(id);
        this.pcDrafts.delete(id);
        return;
      }
      const at = workAtOf(info);
      if (at !== null) this.workedAt.set(id, at);
      const prev = this.lastWork.get(id);
      const unfinished = info.unfinished === true;
      this.lastWork.set(id, { state: info.state, since: info.since, unfinished });
      if (prev && prev.state === info.state && prev.since === info.since && prev.unfinished === unfinished) return;
      // What claude started still runs: the finish is told later.
      if (unfinished) return;
      if (info.state !== 'done' && info.state !== 'input') return;
      const row = this.deps.sm.get(id);
      if (!row) return;
      this.markSince.set(id, info.since);
      this.seen.delete(id);
      this.notifier.onMark(id, tabName(row), info.state);
    } catch (err) {
      console.error(`[remote] work-state notice failed: ${(err as Error).name}`);
    }
  }

  private isUnseen(id: string, kind: MarkKind): boolean {
    if (this.seen.has(id)) return false;
    const w = this.deps.sm.workInfo(id);
    return w !== null && w.state === kind && w.since === this.markSince.get(id);
  }

  private prepare(store: RemoteStore, sub: PushSubscriptionLike, body: Buffer): PushRequest | null {
    if (!pushEndpointAllowed(sub.endpoint)) return null;
    try {
      return pushRequest(sub, body, store.vapid(), { ttlSeconds: NOTICE_TTL_S, now: this.now() });
    } catch {
      return null;
    }
  }

  /** Clears a device's subscription unless it subscribed again meanwhile.
   *  Through the store open now: one from before an off/on would write its
   *  old contents over the file. Off: left for the next 404/410. */
  private dropPush(deviceId: string, sub: PushSubscriptionLike): void {
    const store = this.running?.store;
    if (!store) return;
    try {
      if (store.get(deviceId)?.push?.endpoint === sub.endpoint) store.setPush(deviceId, null);
    } catch { /* tried again at the next 404/410 */ }
  }

  /** Fire and forget: nothing here throws or rejects. */
  private sendNotice(p: NoticePayload): void {
    const store = this.running?.store;
    if (!store) return;
    let targets: { id: string; push: PushSubscriptionLike }[];
    try { targets = store.pushTargets(); } catch { return; }
    const body = encodeNotice(p);
    for (const t of targets) {
      if (!pushEndpointAllowed(t.push.endpoint)) continue;
      const req = this.prepare(store, t.push, body);
      if (!req) {
        console.error('[remote] a push subscription could not be used');
        continue;
      }
      void Promise.resolve()
        .then(() => this.sendPush(req, PUSH_TIMEOUT_MS))
        .then((status) => {
          if (status === 404 || status === 410) this.dropPush(t.id, t.push);
          else if (status < 200 || status >= 300) console.error(`[remote] the push service refused a notice (${status})`);
        }, () => { console.error('[remote] the push service could not be reached'); })
        .catch(() => { /* never escapes */ });
    }
  }

  private tabDeps(): TabAccessDeps {
    const { sm, schedules } = this.deps;
    let rows: SessionRow[] | null = null;
    return {
      rows: () => (rows ??= sm.list()),
      groups: () => this.deps.groups(),
      workInfo: (id) => sm.workInfo(id),
      lastWorkAt: (id) => this.workedAt.get(id) ?? null,
      cliState: (id) => sm.cliState(id),
      lastKeyedAt: (id) => sm.lastKeyedAt(id),
      hasDraft: (id) => sm.hasDraft(id),
      pcDraft: (id) => this.pcDraft(id),
      outsideBlock: (id, own) => schedules.outsideBlock(id, own) ?? (this.pcDraft(id) ? R_PC_DRAFT : null),
      holdOf: (id) => schedules.holdOf(id),
      ownKeysAt: (id) => this.ownKeys.get(id) ?? null,
      now: this.now,
    };
  }

  private tabSignature(): string { return JSON.stringify(this.listTabs()); }

  private fireTabs(): void {
    for (const cb of [...this.tabListeners]) {
      try { cb(); } catch { /* one listener does not stop the rest */ }
    }
  }

  /** The list can change with no event (the typing window, keys at the PC): compare it. */
  private checkTabs(): void {
    if (this.tabListeners.size === 0) { this.tabSig = null; return; }
    const sig = this.tabSignature();
    if (sig === this.tabSig) return;
    const first = this.tabSig === null;
    this.tabSig = sig;
    if (!first) this.fireTabs();
  }
}
