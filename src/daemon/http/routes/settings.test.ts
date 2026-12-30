import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataStore } from '../../store/MetadataStore.js';
import { PtyManager, type FakePty } from '../../session/PtyManager.js';
import { SessionManager } from '../../session/SessionManager.js';
import { RestorePlanner } from '../../lifecycle/RestorePlanner.js';
import { Config } from '../../config/Config.js';
import { buildServer } from '../server.js';
import { CliUpdateNotice } from '../../util/cliUpdateNotice.js';

function fakePty(): FakePty {
  return { pid: 1, onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} };
}

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ai-explorer-settings-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function setup(cliUpdateNotice?: CliUpdateNotice, preset?: Parameters<typeof Config.update>[1], cliSignalsMissing?: () => boolean) {
  const configPath = join(root, 'config.json');
  Config.bootstrap(configPath);
  if (preset) Config.update(configPath, preset);
  const config = Config.load(configPath);
  const store = MetadataStore.open(join(root, 'session.db'));
  const sm = new SessionManager({
    store,
    makePtyManager: (hooks) => new PtyManager(() => fakePty(), hooks),
    eventRoot: join(root, 'sessions'),
    now: () => 1000,
    idGen: () => 's-1',
  });
  const planner = new RestorePlanner({ store, eventRoot: join(root, 'sessions') });
  const server = buildServer({
    config, sm, planner, store, configPath,
    ...(cliUpdateNotice ? { cliUpdateNotice } : {}),
    ...(cliSignalsMissing ? { cliSignalsMissing } : {}),
  });
  const auth = { authorization: `Bearer ${config.token}` };
  return { server, configPath, auth, close: async () => { await server.close(); store.close(); } };
}

describe('settings routes', () => {
  it('GET /api/settings returns the current snapshot', async () => {
    const { server, auth, close } = setup();
    try {
      const res = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toMatchObject({ dataPath: expect.any(String) });
      expect(body.layoutMode).toBeUndefined();
      expect(body.yoloMode).toBeUndefined();
    } finally { await close(); }
  });

  it('GET says cliSignalsMissing only while the signal helper is gone', async () => {
    let missing = true;
    const { server, auth, close } = setup(undefined, undefined, () => missing);
    try {
      const get = async () => (await server.inject({ method: 'GET', url: '/api/settings', headers: auth })).json();
      expect((await get()).cliSignalsMissing).toBe(true);
      missing = false;
      expect('cliSignalsMissing' in (await get())).toBe(false);
      // a save tells it too (the signals turned on, or the file came back)
      missing = true;
      const put = await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { cliSignals: true } });
      expect(put.json().cliSignalsMissing).toBe(true);
    } finally { await close(); }
  });

  it('a new (AI-only) install: GET lists the retired tools, PUT refuses them on a pane', async () => {
    const { server, configPath, auth, close } = setup();
    try {
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().retiredTools).toEqual(['shell', 'cursor', 'opencode']);
      const put = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth,
        payload: { paneAssignments: { 'pane-top-left': 'claude', 'pane-bottom-right': 'shell' } },
      });
      expect(put.statusCode).toBe(400);
      expect(put.json()).toEqual({ error: 'tool-retired', tool: 'shell' });
      expect(JSON.parse(readFileSync(configPath, 'utf8')).paneAssignments).toBeUndefined();
      // AI CLIs save as before.
      const ok = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth,
        payload: { paneAssignments: { 'pane-top-left': 'claude' } },
      });
      expect(ok.statusCode).toBe(200);
      // Not something a client can switch (the schema drops the key).
      await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { aiOnly: false } });
      expect(JSON.parse(readFileSync(configPath, 'utf8')).aiOnly).toBe(true);
      const again = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(again.json().retiredTools).toEqual(['shell', 'cursor', 'opencode']);
    } finally { await close(); }
  });

  // 기존 사용자는 영향이 없어야 한다.
  it('an existing install: nothing retired, a cmd pane saves as before', async () => {
    writeFileSync(join(root, 'config.json'), JSON.stringify({
      token: 'x'.repeat(43), bind: '127.0.0.1', port: 58479, dataPath: join(root, 'data'),
      dataPathConfirmed: true, onboardingDone: true,
    }), 'utf8');
    const { server, auth, close } = setup();
    try {
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().retiredTools).toEqual([]);
      const put = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth,
        payload: { paneAssignments: { 'pane-bottom-right': 'shell' } },
      });
      expect(put.statusCode).toBe(200);
    } finally { await close(); }
  });

  it('PUT /api/settings persists paneMode and GET returns it', async () => {
    const { server, configPath, auth, close } = setup();
    try {
      const put = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth,
        payload: { paneMode: 'free' },
      });
      expect(put.statusCode).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).paneMode).toBe('free');
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().paneMode).toBe('free');
      // Schema rejects unknown modes.
      const bad = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth,
        payload: { paneMode: 'random' },
      });
      expect(bad.statusCode).toBe(400);
    } finally { await close(); }
  });

  it('PUT /api/settings persists screenStyle (absent until set) and rejects unknown ones', async () => {
    const { server, configPath, auth, close } = setup();
    try {
      const before = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(before.json().screenStyle).toBeUndefined();
      const put = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth, payload: { screenStyle: 'groups' },
      });
      expect(put.statusCode).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).screenStyle).toBe('groups');
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().screenStyle).toBe('groups');
      const bad = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth, payload: { screenStyle: 'tiles' },
      });
      expect(bad.statusCode).toBe(400);
    } finally { await close(); }
  });

  it('PUT /api/settings persists groupRailCollapsed (absent until set)', async () => {
    const { server, configPath, auth, close } = setup();
    try {
      const before = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(before.json().groupRailCollapsed).toBeUndefined();
      const put = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth, payload: { groupRailCollapsed: true },
      });
      expect(put.statusCode).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).groupRailCollapsed).toBe(true);
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().groupRailCollapsed).toBe(true);
      const bad = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth, payload: { groupRailCollapsed: 'yes' },
      });
      expect(bad.statusCode).toBe(400);
    } finally { await close(); }
  });

  it('PUT /api/settings persists groupRailWidth (absent until set) within 160–480', async () => {
    const { server, configPath, auth, close } = setup();
    try {
      const before = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(before.json().groupRailWidth).toBeUndefined();
      const put = await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { groupRailWidth: 260 } });
      expect(put.statusCode).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).groupRailWidth).toBe(260);
      expect((await server.inject({ method: 'GET', url: '/api/settings', headers: auth })).json().groupRailWidth).toBe(260);
      for (const bad of [100, 600, 210.5, 'wide']) {
        const r = await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { groupRailWidth: bad } });
        expect(r.statusCode).toBe(400);
      }
    } finally { await close(); }
  });

  it('PUT /api/settings persists layoutMode and yoloMode', async () => {
    const { server, configPath, auth, close } = setup();
    try {
      const res = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth,
        payload: { layoutMode: 'two', yoloMode: true },
      });
      expect(res.statusCode).toBe(200);
      const onDisk = JSON.parse(readFileSync(configPath, 'utf8'));
      expect(onDisk.layoutMode).toBe('two');
      expect(onDisk.yoloMode).toBe(true);
    } finally { await close(); }
  });

  it('PUT /api/settings persists cursorBlink', async () => {
    const { server, configPath, auth, close } = setup();
    try {
      const res = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth,
        payload: { cursorBlink: true },
      });
      expect(res.statusCode).toBe(200);
      const onDisk = JSON.parse(readFileSync(configPath, 'utf8'));
      expect(onDisk.cursorBlink).toBe(true);

      // GET reflects the new value
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().cursorBlink).toBe(true);
    } finally { await close(); }
  });

  it('PUT /api/settings persists idleSuspendEnabled and idleSuspendMinutes', async () => {
    const { server, configPath, auth, close } = setup();
    try {
      const res = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth,
        payload: { idleSuspendEnabled: false, idleSuspendMinutes: 20 },
      });
      expect(res.statusCode).toBe(200);
      const onDisk = JSON.parse(readFileSync(configPath, 'utf8'));
      expect(onDisk.idleSuspendEnabled).toBe(false);
      expect(onDisk.idleSuspendMinutes).toBe(20);

      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().idleSuspendEnabled).toBe(false);
      expect(get.json().idleSuspendMinutes).toBe(20);
    } finally { await close(); }
  });

  it('PUT /api/settings persists terminal appearance fields', async () => {
    const { server, configPath, auth, close } = setup();
    try {
      const res = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth,
        payload: { terminalLineHeight: 1.4, terminalFontFamily: 'D2Coding, monospace' },
      });
      expect(res.statusCode).toBe(200);
      const onDisk = JSON.parse(readFileSync(configPath, 'utf8'));
      expect(onDisk.terminalLineHeight).toBe(1.4);
      expect(onDisk.terminalFontFamily).toBe('D2Coding, monospace');

      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().terminalLineHeight).toBe(1.4);
      expect(get.json().terminalFontFamily).toBe('D2Coding, monospace');
    } finally { await close(); }
  });

  it('PUT /api/settings ignores the removed terminal keys (an older window may still send them)', async () => {
    const { server, configPath, auth, close } = setup();
    try {
      const res = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth,
        payload: { terminalScrollback: 5000, terminalWheelSpeed: 2, terminalFontSize: 64, terminalLineHeight: 1.3 },
      });
      expect(res.statusCode).toBe(200);
      const onDisk = JSON.parse(readFileSync(configPath, 'utf8'));
      expect(onDisk.terminalLineHeight).toBe(1.3);
      expect(onDisk).not.toHaveProperty('terminalScrollback');
      expect(onDisk).not.toHaveProperty('terminalWheelSpeed');
      expect(onDisk).not.toHaveProperty('terminalFontSize');
      const get = (await server.inject({ method: 'GET', url: '/api/settings', headers: auth })).json();
      expect(get).not.toHaveProperty('terminalScrollback');
      expect(get).not.toHaveProperty('terminalWheelSpeed');
      expect(get).not.toHaveProperty('terminalFontSize');
    } finally { await close(); }
  });

  it('PUT /api/settings rejects idleSuspendMinutes below 1 with 400', async () => {
    const { server, auth, close } = setup();
    try {
      const res = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth,
        payload: { idleSuspendMinutes: 0 },
      });
      expect(res.statusCode).toBe(400);
    } finally { await close(); }
  });

  it('PUT /api/settings rejects unwritable dataPath with 400', async () => {
    const { server, auth, close } = setup();
    try {
      const res = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth,
        payload: { dataPath: '\0/bad/path/that/cannot/exist' },
      });
      expect(res.statusCode).toBe(400);
    } finally { await close(); }
  });
});

describe('settings routes — dataPath', () => {
  const put = (server: ReturnType<typeof setup>['server'], auth: Record<string, string>, dataPath: string) =>
    server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { dataPath } });

  it('refuses a path that is not absolute (400, Korean message) and creates nothing under the cwd', async () => {
    const { server, auth, close } = setup();
    const name = `aie-relative-${process.pid}`;
    try {
      const before = (await server.inject({ method: 'GET', url: '/api/settings', headers: auth })).json().dataPath;
      for (const p of [name, `./${name}`, `..\\${name}`, `C:${name}`, `${name}/sub`]) {
        const res = await put(server, auth, p);
        expect(res.statusCode, p).toBe(400);
        expect(res.json().error, p).toMatch(/[가-힣]/);
        expect(res.json().error, p).toMatch(/절대/);
      }
      expect(existsSync(join(process.cwd(), name))).toBe(false);
      expect(existsSync(join(process.cwd(), '..', name))).toBe(false);
      const after = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(after.json().dataPath).toBe(before);
    } finally {
      await rm(join(process.cwd(), name), { recursive: true, force: true });
      await rm(join(process.cwd(), '..', name), { recursive: true, force: true });
      await close();
    }
  });

  it('still takes an absolute path, made if missing', async () => {
    const { server, auth, close } = setup();
    try {
      const dir = join(root, 'new-data');
      const res = await put(server, auth, dir);
      expect(res.statusCode).toBe(200);
      expect(existsSync(dir)).toBe(true);
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().dataPath).toBe(dir);
    } finally { await close(); }
  });
});

describe('settings routes — cliOptions', () => {
  it('round-trips per-CLI options', async () => {
    const { server, auth, close } = setup();
    try {
      const cliOptions = { codex: { yolo: true, noDaemon: false, extraArgs: '--model gpt-5' }, claude: { yolo: false } };
      const put = await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { cliOptions } });
      expect(put.statusCode).toBe(200);
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().cliOptions).toEqual(cliOptions);
    } finally { await close(); }
  });

  it('keeps a saved OpenCode entry when the window leaves it out', async () => {
    const { server, auth, close } = setup();
    try {
      const first = { claude: { yolo: true }, opencode: { extraArgs: '--old' } };
      await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { cliOptions: first } });
      const put = await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { cliOptions: { claude: { yolo: false } } } });
      expect(put.statusCode).toBe(200);
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().cliOptions).toEqual({ claude: { yolo: false }, opencode: { extraArgs: '--old' } });
    } finally { await close(); }
  });

  it('saves korean and rejects a non-boolean one (400)', async () => {
    const { server, auth, close } = setup();
    try {
      const cliOptions = { claude: { korean: true }, codex: { korean: false } };
      const put = await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { cliOptions } });
      expect(put.statusCode).toBe(200);
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().cliOptions).toEqual(cliOptions);
      const bad = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth, payload: { cliOptions: { claude: { korean: 'yes' } } },
      });
      expect(bad.statusCode).toBe(400);
    } finally { await close(); }
  });

  it('saves cliSignals (default on), and rejects a non-boolean one (400)', async () => {
    const { server, auth, close } = setup();
    try {
      const first = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(first.json().cliSignals).not.toBe(false);
      const put = await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { cliSignals: false } });
      expect(put.statusCode).toBe(200);
      const off = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(off.json().cliSignals).toBe(false);
      const back = await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { cliSignals: true } });
      expect(back.statusCode).toBe(200);
      expect((await server.inject({ method: 'GET', url: '/api/settings', headers: auth })).json().cliSignals).toBe(true);
      const bad = await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { cliSignals: 'yes' } });
      expect(bad.statusCode).toBe(400);
    } finally { await close(); }
  });

  it('rejects extra args with shell metacharacters (400)', async () => {
    const { server, auth, close } = setup();
    try {
      const res = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth,
        payload: { cliOptions: { claude: { extraArgs: '--x & del *' } } },
      });
      expect(res.statusCode).toBe(400);
    } finally { await close(); }
  });
});

describe('settings routes — the one-time CLI update notice', () => {
  const noticeWith = (...tools: string[]): CliUpdateNotice => { const n = new CliUpdateNotice(); n.set(tools); return n; };
  const saved = (configPath: string): Record<string, unknown> => JSON.parse(readFileSync(configPath, 'utf8'));

  it('GET carries the CLIs left alone at this start', async () => {
    const { server, auth, close } = setup(noticeWith('codex'));
    try {
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().cliUpdateNotice).toEqual({ tools: ['codex'] });
    } finally { await close(); }
  });

  it('an answer is saved and ends the notice for this start', async () => {
    const { server, configPath, auth, close } = setup(noticeWith('codex'));
    try {
      const put = await server.inject({
        method: 'PUT', url: '/api/settings', headers: auth, payload: { autoUpdateCli: true, cliUpdateNoticeSeen: true },
      });
      expect(put.statusCode).toBe(200);
      expect(saved(configPath)).toMatchObject({ autoUpdateCli: true, cliUpdateNoticeSeen: true });
      expect(put.json()).toEqual({ ok: true, cliUpdateNotice: null });
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().cliUpdateNotice).toBeUndefined();
    } finally { await close(); }
  });

  it('switching 자동 업데이트 in 설정 answers it too', async () => {
    const { server, configPath, auth, close } = setup(noticeWith('codex'));
    try {
      await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { autoUpdateCli: false } });
      expect(saved(configPath)).toMatchObject({ autoUpdateCli: false, cliUpdateNoticeSeen: true });
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().cliUpdateNotice).toBeUndefined();
    } finally { await close(); }
  });

  it('saving 설정 with 자동 업데이트 unchanged does not', async () => {
    const { server, configPath, auth, close } = setup(noticeWith('codex'));
    try {
      // Unset reads as on: sending true again is no change.
      const put = await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { autoUpdateCli: true, paneMode: 'free' } });
      expect(saved(configPath)['cliUpdateNoticeSeen']).toBeUndefined();
      expect(put.json().cliUpdateNotice).toEqual({ tools: ['codex'] });
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().cliUpdateNotice).toEqual({ tools: ['codex'] });
    } finally { await close(); }
  });
});

describe('settings routes — the one-time 유휴 탭 자동 종료 notice', () => {
  const saved = (configPath: string): Record<string, unknown> => JSON.parse(readFileSync(configPath, 'utf8'));

  it('GET carries standbyNoticeSeen, unset for a config from before it', async () => {
    const { server, configPath, auth, close } = setup(undefined, { idleSuspendEnabled: true });
    try {
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().idleSuspendEnabled).toBe(true);
      expect(get.json().standbyNoticeSeen).toBeUndefined();
      const put = await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { standbyNoticeSeen: true } });
      expect(put.statusCode).toBe(200);
      expect(saved(configPath)).toMatchObject({ idleSuspendEnabled: true, standbyNoticeSeen: true });
      const again = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(again.json().standbyNoticeSeen).toBe(true);
    } finally { await close(); }
  });

  it('turning 유휴 탭 자동 종료 on yourself marks it seen', async () => {
    const { server, configPath, auth, close } = setup();
    try {
      await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { idleSuspendEnabled: true } });
      expect(saved(configPath)).toMatchObject({ idleSuspendEnabled: true, standbyNoticeSeen: true });
    } finally { await close(); }
  });

  it('saving 설정 with it already on does not', async () => {
    const { server, configPath, auth, close } = setup(undefined, { idleSuspendEnabled: true });
    try {
      await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { idleSuspendEnabled: true, idleSuspendMinutes: 15 } });
      expect(saved(configPath)['standbyNoticeSeen']).toBeUndefined();
    } finally { await close(); }
  });

  it('turning it off does not mark it seen', async () => {
    const { server, configPath, auth, close } = setup(undefined, { idleSuspendEnabled: true });
    try {
      await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { idleSuspendEnabled: false } });
      expect(saved(configPath)['standbyNoticeSeen']).toBeUndefined();
    } finally { await close(); }
  });

  it('the notice that visible tabs are closed too: GET, PUT, and turning it on yourself', async () => {
    const a = setup(undefined, { idleSuspendEnabled: true, standbyNoticeSeen: true });
    try {
      const get = await a.server.inject({ method: 'GET', url: '/api/settings', headers: a.auth });
      expect(get.json().standbyVisibleNoticeSeen).toBeUndefined();
      const put = await a.server.inject({ method: 'PUT', url: '/api/settings', headers: a.auth, payload: { standbyVisibleNoticeSeen: true } });
      expect(put.statusCode).toBe(200);
      expect(saved(a.configPath)).toMatchObject({ standbyNoticeSeen: true, standbyVisibleNoticeSeen: true });
      const again = await a.server.inject({ method: 'GET', url: '/api/settings', headers: a.auth });
      expect(again.json().standbyVisibleNoticeSeen).toBe(true);
    } finally { await a.close(); }
    const b = setup();
    try {
      await b.server.inject({ method: 'PUT', url: '/api/settings', headers: b.auth, payload: { idleSuspendEnabled: true } });
      expect(saved(b.configPath)).toMatchObject({ idleSuspendEnabled: true, standbyNoticeSeen: true, standbyVisibleNoticeSeen: true });
    } finally { await b.close(); }
  });

  it('보고 있는 탭도 닫기: GET carries it, unset for a config from before it', async () => {
    const { server, configPath, auth, close } = setup(undefined, { idleSuspendEnabled: true, standbyNoticeSeen: true });
    try {
      const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
      expect(get.json().idleSuspendVisible).toBeUndefined();
      // An unrelated save (설정 › 적용) leaves it and the notice unanswered.
      await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { idleSuspendEnabled: true, idleSuspendMinutes: 15 } });
      expect(saved(configPath)['idleSuspendVisible']).toBeUndefined();
      expect(saved(configPath)['standbyVisibleNoticeSeen']).toBeUndefined();
    } finally { await close(); }
  });

  it('choosing it either way answers the notice (also from a config before either notice)', async () => {
    for (const [choice, before] of [
      [true, { idleSuspendEnabled: true, standbyNoticeSeen: true }],
      [false, { idleSuspendEnabled: true, standbyNoticeSeen: true }],
      [false, { idleSuspendEnabled: true }],
    ] as const) {
      const { server, configPath, auth, close } = setup(undefined, { ...before });
      try {
        const put = await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { idleSuspendVisible: choice } });
        expect(put.statusCode).toBe(200);
        expect(saved(configPath)).toMatchObject({ idleSuspendVisible: choice, standbyNoticeSeen: true, standbyVisibleNoticeSeen: true });
        const get = await server.inject({ method: 'GET', url: '/api/settings', headers: auth });
        expect(get.json().idleSuspendVisible).toBe(choice);
      } finally { await close(); }
    }
  });

  it('turning 유휴 탭 자동 종료 on yourself: on screen too when unset, an earlier choice kept', async () => {
    const fresh = setup();
    try {
      await fresh.server.inject({ method: 'PUT', url: '/api/settings', headers: fresh.auth, payload: { idleSuspendEnabled: true } });
      expect(saved(fresh.configPath)).toMatchObject({ idleSuspendEnabled: true, idleSuspendVisible: true });
    } finally { await fresh.close(); }
    const kept = setup(undefined, { idleSuspendEnabled: false, idleSuspendVisible: false });
    try {
      await kept.server.inject({ method: 'PUT', url: '/api/settings', headers: kept.auth, payload: { idleSuspendEnabled: true } });
      expect(saved(kept.configPath)).toMatchObject({ idleSuspendEnabled: true, idleSuspendVisible: false });
    } finally { await kept.close(); }
    const unchecked = setup();
    try {
      await unchecked.server.inject({
        method: 'PUT', url: '/api/settings', headers: unchecked.auth, payload: { idleSuspendEnabled: true, idleSuspendVisible: false },
      });
      expect(saved(unchecked.configPath)).toMatchObject({ idleSuspendEnabled: true, idleSuspendVisible: false });
    } finally { await unchecked.close(); }
  });

  it('turning it off leaves the choice alone', async () => {
    const { server, configPath, auth, close } = setup(undefined, { idleSuspendEnabled: true });
    try {
      await server.inject({ method: 'PUT', url: '/api/settings', headers: auth, payload: { idleSuspendEnabled: false } });
      expect(saved(configPath)['idleSuspendVisible']).toBeUndefined();
    } finally { await close(); }
  });
});
