import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config, configRestoredAtStart, readConfigText, retiredTools } from './Config.js';

let dir: string;
let configPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ai-explorer-config-'));
  configPath = join(dir, 'config.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('cliSignals', () => {
  it('is absent (= on) until saved; update stores it and a new bootstrap reads it back', () => {
    Config.bootstrap(configPath);
    expect(Config.load(configPath).cliSignals).toBeUndefined();
    Config.update(configPath, { cliSignals: false });
    expect(Config.bootstrap(configPath).cliSignals).toBe(false);
    Config.update(configPath, { cliSignals: true });
    expect(Config.bootstrap(configPath).cliSignals).toBe(true);
  });

  it('saving another setting does not add the key', () => {
    Config.bootstrap(configPath);
    Config.update(configPath, { yoloMode: true });
    expect('cliSignals' in JSON.parse(readFileSync(configPath, 'utf8'))).toBe(false);
  });
});

describe('hand-edited values of the wrong kind', () => {
  it('a text setting holding something else reads as not set; other kinds, unknown values and dataPath stay', () => {
    Config.bootstrap(configPath);
    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    Object.assign(raw, {
      terminalFontFamily: 42, paneMode: 7, screenStyle: 'future-style',
      // a number written as text becomes the number (설정 would otherwise save the 30-day default back)
      logRetentionDays: ' 365 ', terminalLineHeight: '1.2', cursorBlink: 'yes', idleSuspendMinutes: 2.5, someNewKey: 1,
      cliOptions: { claude: { extraArgs: 123, yolo: true }, codex: { extraArgs: '--x' } },
    });
    writeFileSync(configPath, JSON.stringify(raw));
    const c = Config.load(configPath) as unknown as Record<string, unknown>;
    expect('terminalFontFamily' in c).toBe(false);
    expect('paneMode' in c).toBe(false);
    expect(c['screenStyle']).toBe('future-style');
    expect(c['logRetentionDays']).toBe(365);
    expect(c['terminalLineHeight']).toBe(1.2);
    expect(c['cursorBlink']).toBe('yes');
    expect(c['idleSuspendMinutes']).toBe(2.5);
    expect(c['someNewKey']).toBe(1);
    expect(c['cliOptions']).toEqual({ claude: { yolo: true }, codex: { extraArgs: '--x' } });
    expect(c['dataPath']).toBe(raw.dataPath);
  });

  it('only plain numbers written as text are turned into numbers', () => {
    Config.bootstrap(configPath);
    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    Object.assign(raw, { logRetentionDays: '2.5', idleSuspendMinutes: 'soon', groupRailWidth: '', terminalLineHeight: '1'.repeat(400) });
    writeFileSync(configPath, JSON.stringify(raw));
    const c = Config.load(configPath) as unknown as Record<string, unknown>;
    expect(c['logRetentionDays']).toBe('2.5'); // integer setting: left as it was
    expect(c['idleSuspendMinutes']).toBe('soon');
    expect(c['groupRailWidth']).toBe('');
    expect(c['terminalLineHeight']).toBe('1'.repeat(400)); // would be Infinity, saved as null
  });
});

describe('remoteWeb', () => {
  it('update stores remoteWeb and a new bootstrap reads it back', () => {
    Config.bootstrap(configPath);
    Config.update(configPath, { remoteWeb: { enabled: true, port: 58491 } });
    const again = Config.bootstrap(configPath);
    expect(again.remoteWeb).toEqual({ enabled: true, port: 58491 });
  });

  it('a config without remoteWeb reads undefined and saving another setting does not add the key', () => {
    Config.bootstrap(configPath);
    expect(Config.load(configPath).remoteWeb).toBeUndefined();
    Config.update(configPath, { yoloMode: true });
    expect(Config.load(configPath).remoteWeb).toBeUndefined();
    expect(Object.keys(JSON.parse(readFileSync(configPath, 'utf8')))).not.toContain('remoteWeb');
  });
});

describe('Config.bootstrap', () => {
  it('creates a new config file when none exists', () => {
    const cfg = Config.bootstrap(configPath);
    expect(existsSync(configPath)).toBe(true);
    expect(cfg.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cfg.bind).toBe('127.0.0.1');
    expect(cfg.port).toBe(58479);
    expect(typeof cfg.dataPath).toBe('string');
    expect(cfg.dataPath.length).toBeGreaterThan(0);
  });

  it('fresh install starts unconfirmed with the setup guide pending', () => {
    const cfg = Config.bootstrap(configPath);
    expect(cfg.dataPathConfirmed).toBe(false);
    expect(cfg.onboardingDone).toBe(false);
  });

  it('a fresh install quit halfway through first run still gets the guide next start', () => {
    Config.bootstrap(configPath);
    const again = Config.bootstrap(configPath);
    expect(again.dataPathConfirmed).toBe(false);
    expect(again.onboardingDone).toBe(false);
  });

  // 기존 사용자는 영향이 없어야 한다 — the guide must never appear on an upgrade.
  it('an existing user config (predates onboardingDone) is marked done and persisted', () => {
    writeFileSync(configPath, JSON.stringify({
      token: 'x'.repeat(43), bind: '127.0.0.1', port: 58479, dataPath: join(dir, 'data'),
      dataPathConfirmed: true, layoutMode: 'four', yoloMode: true,
    }), 'utf8');
    const cfg = Config.bootstrap(configPath);
    expect(cfg.onboardingDone).toBe(true);
    const saved = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(saved.onboardingDone).toBe(true);
    // Nothing else of theirs changes.
    expect(saved).toMatchObject({ dataPathConfirmed: true, layoutMode: 'four', yoloMode: true, dataPath: join(dir, 'data') });
  });

  it('an existing user from before dataPathConfirmed is marked done too', () => {
    writeFileSync(configPath, JSON.stringify({
      token: 'x'.repeat(43), bind: '127.0.0.1', port: 58479, dataPath: join(dir, 'data'),
    }), 'utf8');
    expect(Config.bootstrap(configPath).onboardingDone).toBe(true);
  });

  it('an installer-created config (dataPathConfirmed:false, no onboardingDone) gets the guide', () => {
    writeFileSync(configPath, JSON.stringify({
      token: 'x'.repeat(43), bind: '127.0.0.1', port: 58479, dataPath: join(dir, 'data'), dataPathConfirmed: false,
    }), 'utf8');
    expect(Config.bootstrap(configPath).onboardingDone).toBe(false);
  });

  describe('aiOnly (new installs have no cmd/Cursor/OpenCode)', () => {
    const base = { token: 'x'.repeat(43), bind: '127.0.0.1', port: 58479 };

    it('a fresh config is AI-only', () => {
      const cfg = Config.bootstrap(configPath);
      expect(cfg.aiOnly).toBe(true);
      expect(retiredTools(cfg)).toEqual(['shell', 'cursor', 'opencode']);
    });

    it('a config the new installer wrote (aiOnly:true) stays AI-only', () => {
      writeFileSync(configPath, JSON.stringify({
        ...base, dataPath: join(dir, 'data'), dataPathConfirmed: false, onboardingDone: false, aiOnly: true,
      }), 'utf8');
      expect(retiredTools(Config.bootstrap(configPath))).toEqual(['shell', 'cursor', 'opencode']);
    });

    // 기존 사용자는 영향이 없어야 한다: nothing is added to a config that exists.
    it.each([
      ['finished guide', { dataPathConfirmed: true, onboardingDone: true }],
      ['guide not finished yet (upgraded mid-setup)', { dataPathConfirmed: true, onboardingDone: false }],
      ['older installer config never launched', { dataPathConfirmed: false }],
      ['from before every flag', {}],
    ])('an existing config keeps every tool: %s', (_name, flags) => {
      writeFileSync(configPath, JSON.stringify({ ...base, dataPath: join(dir, 'data'), ...flags }), 'utf8');
      const cfg = Config.bootstrap(configPath);
      expect(retiredTools(cfg)).toEqual([]);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).aiOnly).toBeUndefined();
    });

    it('a lost config beside an existing session.db is not a new install', () => {
      writeFileSync(join(dir, 'session.db'), '');
      const cfg = Config.bootstrap(configPath);
      expect(cfg.aiOnly).toBeUndefined();
      expect(retiredTools(cfg)).toEqual([]);
    });

    it('an AI-only config drops a retired tool saved on a pane (it would block every save)', () => {
      writeFileSync(configPath, JSON.stringify({
        ...base, dataPath: join(dir, 'data'), aiOnly: true,
        paneAssignments: { 'pane-top-left': 'claude', 'pane-bottom-right': 'shell' },
      }), 'utf8');
      expect(Config.bootstrap(configPath).paneAssignments).toEqual({ 'pane-top-left': 'claude' });
    });

    it('an existing config keeps its cmd pane', () => {
      writeFileSync(configPath, JSON.stringify({
        ...base, dataPath: join(dir, 'data'), paneAssignments: { 'pane-bottom-right': 'shell' },
      }), 'utf8');
      expect(Config.bootstrap(configPath).paneAssignments).toEqual({ 'pane-bottom-right': 'shell' });
    });

    it('absent reads as an existing install', () => {
      expect(retiredTools({})).toEqual([]);
    });
  });

  it('keeps a finished guide finished', () => {
    writeFileSync(configPath, JSON.stringify({
      token: 'x'.repeat(43), bind: '127.0.0.1', port: 58479, dataPath: join(dir, 'data'),
      dataPathConfirmed: true, onboardingDone: true,
    }), 'utf8');
    expect(Config.bootstrap(configPath).onboardingDone).toBe(true);
  });

  it('existing config without dataPathConfirmed migrates to true on bootstrap (no picker on upgrade)', () => {
    // Simulate a pre-flag install: a config that has a dataPath but no flag.
    writeFileSync(configPath, JSON.stringify({
      token: 'x'.repeat(43), bind: '127.0.0.1', port: 58479, dataPath: join(dir, 'data'),
    }), 'utf8');
    const cfg = Config.bootstrap(configPath);
    expect(cfg.dataPathConfirmed).toBe(true);
    // Persisted, so the next load also skips the picker.
    expect(JSON.parse(readFileSync(configPath, 'utf8')).dataPathConfirmed).toBe(true);
  });

  it('keeps an explicit dataPathConfirmed:false (installer-created config) so the first-run picker still shows', () => {
    writeFileSync(configPath, JSON.stringify({
      token: 'x'.repeat(43), bind: '127.0.0.1', port: 58479, dataPath: join(dir, 'data'), dataPathConfirmed: false,
    }), 'utf8');
    expect(Config.bootstrap(configPath).dataPathConfirmed).toBe(false);
    expect(JSON.parse(readFileSync(configPath, 'utf8')).dataPathConfirmed).toBe(false);
  });

  it('parses a config file written with a UTF-8 BOM (PowerShell 5.1 Set-Content -Encoding UTF8)', () => {
    // post-install.ps1 runs under Windows PowerShell 5.1, whose
    // `Set-Content -Encoding UTF8` prepends a BOM (EF BB BF). Node's
    // readFileSync('utf8') does NOT strip it, and JSON.parse throws on a
    // leading ﻿ — which crashed the daemon before it created the DB or
    // window on clean-PC installs. load() must tolerate the BOM.
    writeFileSync(configPath, '﻿' + JSON.stringify({
      token: 'bom-token-value', bind: '127.0.0.1', port: 58479, dataPath: 'D:/data',
    }), 'utf8');
    const cfg = Config.bootstrap(configPath);
    expect(cfg.token).toBe('bom-token-value');
    expect(cfg.port).toBe(58479);
  });

  it('keeps an existing config file (token/port/dataPath) on bootstrap', () => {
    writeFileSync(configPath, JSON.stringify({
      token: 'preexisting-token-value',
      bind: '127.0.0.1',
      port: 9000,
      dataPath: 'D:/data',
    }));
    const cfg = Config.bootstrap(configPath);
    expect(cfg.token).toBe('preexisting-token-value');
    expect(cfg.port).toBe(9000);
    expect(cfg.dataPath).toBe('D:/data');
  });

  it('forces a legacy 0.0.0.0 bind back to loopback on start (no remote access)', () => {
    writeFileSync(configPath, JSON.stringify({
      token: 'x'.repeat(43), bind: '0.0.0.0', port: 9000, dataPath: 'D:/data',
    }));
    const cfg = Config.bootstrap(configPath);
    expect(cfg.bind).toBe('127.0.0.1');
    // Persisted too, so the next start does not have to migrate again.
    expect(JSON.parse(readFileSync(configPath, 'utf8')).bind).toBe('127.0.0.1');
  });


  it('generates different tokens on repeated bootstraps in different paths', () => {
    const a = Config.bootstrap(join(dir, 'a.json'));
    const b = Config.bootstrap(join(dir, 'b.json'));
    expect(a.token).not.toBe(b.token);
  });
});

describe('Config.load', () => {
  it('keeps the old usage-panel keys of an existing config through a save, untouched', () => {
    const old = {
      usageProbeTargets: { claude: true, gemini: true }, usageViewMode: 'right',
      usageAutoRefreshEnabled: true, usageAutoRefreshMinutes: 15, usageDockOpen: true,
    };
    writeFileSync(configPath, JSON.stringify({ token: 'abc', bind: '127.0.0.1', port: 58479, dataPath: 'C:/x', ...old }));
    Config.update(configPath, { tabStyle: 'list' });
    const saved = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(saved).toMatchObject({ ...old, tabStyle: 'list', token: 'abc' });
  });

  it('reads an existing config file', () => {
    writeFileSync(configPath, JSON.stringify({
      token: 'abc', bind: '127.0.0.1', port: 58479, dataPath: 'C:/x',
    }));
    const cfg = Config.load(configPath);
    expect(cfg.token).toBe('abc');
  });

  it('throws a clear error when the file is missing', () => {
    expect(() => Config.load(join(dir, 'nope.json')))
      .toThrowError(/config file not found/i);
  });

  it('throws a clear error when the file is malformed', () => {
    writeFileSync(configPath, '{not json');
    expect(() => Config.load(configPath))
      .toThrowError(/failed to parse/i);
  });
});

describe('Config layoutMode and yoloMode', () => {
  it('bootstraps with layoutMode/yoloMode undefined so first-run picker fires', () => {
    const cfg = Config.bootstrap(configPath);
    expect(cfg.layoutMode).toBeUndefined();
    expect(cfg.yoloMode).toBeUndefined();
  });

  it('round-trips layoutMode and yoloMode through load()', () => {
    Config.bootstrap(configPath);
    const cur = JSON.parse(readFileSync(configPath, 'utf8'));
    cur.layoutMode = 'two';
    cur.yoloMode = true;
    writeFileSync(configPath, JSON.stringify(cur, null, 2));
    const loaded = Config.load(configPath);
    expect(loaded.layoutMode).toBe('two');
    expect(loaded.yoloMode).toBe(true);
  });

  it('Config.update merges patch and persists to disk', () => {
    Config.bootstrap(configPath);
    Config.update(configPath, { layoutMode: 'four', yoloMode: false });
    const after = Config.load(configPath);
    expect(after.layoutMode).toBe('four');
    expect(after.yoloMode).toBe(false);
  });

  it('Config.update round-trips idleSuspend fields', () => {
    Config.bootstrap(configPath);
    Config.update(configPath, { idleSuspendEnabled: false, idleSuspendMinutes: 25 });
    const after = Config.load(configPath);
    expect(after.idleSuspendEnabled).toBe(false);
    expect(after.idleSuspendMinutes).toBe(25);
  });

  it('Config.update round-trips terminal appearance fields', () => {
    Config.bootstrap(configPath);
    Config.update(configPath, {
      terminalLineHeight: 1.2, terminalFontFamily: '"Cascadia Code", monospace',
    });
    const after = Config.load(configPath);
    expect(after.terminalLineHeight).toBe(1.2);
    expect(after.terminalFontFamily).toBe('"Cascadia Code", monospace');
  });

  it('a config file still carrying the removed terminal keys loads and saves as before', () => {
    Config.bootstrap(configPath);
    const stale = { ...JSON.parse(readFileSync(configPath, 'utf8')), terminalScrollback: 5000, terminalWheelSpeed: 2, terminalFontSize: 20 };
    writeFileSync(configPath, JSON.stringify(stale));
    expect(() => Config.load(configPath)).not.toThrow();
    const after = Config.update(configPath, { terminalLineHeight: 1.1 });
    expect(after.terminalLineHeight).toBe(1.1);
  });
});

describe('Config writes never leave a half-written file', () => {
  it('update swaps in a whole file, keeps the previous one as .bak and leaves no temp file', () => {
    Config.bootstrap(configPath);
    const before = readFileSync(configPath, 'utf8');
    Config.update(configPath, { layoutMode: 'two' });
    expect(Config.load(configPath).layoutMode).toBe('two');
    expect(readFileSync(`${configPath}.bak`, 'utf8')).toBe(before);
    expect(readdirSync(dir).filter((n) => n.includes('.tmp'))).toEqual([]);
  });

  it('a save that cannot write the new file leaves the current one untouched', () => {
    Config.bootstrap(configPath);
    const before = readFileSync(configPath, 'utf8');
    // A folder where the temp file would go makes the write fail, as a full
    // disk would; the old file must still be whole.
    mkdirSync(join(dir, 'blocked'));
    expect(() => Config.update(configPath, { layoutMode: 'two' }, { tempName: () => join(dir, 'blocked') }))
      .toThrow();
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });

  it('start recovers an unreadable config.json from .bak and keeps the broken file', () => {
    Config.bootstrap(configPath);
    const saved = Config.update(configPath, { layoutMode: 'two' });
    Config.update(configPath, { layoutMode: 'single' });
    writeFileSync(configPath, '{"token": "abc", "por');
    const cfg = Config.bootstrap(configPath);
    expect(cfg.token).toBe(saved.token);
    expect(cfg.layoutMode).toBe('two');
    expect(Config.load(configPath).layoutMode).toBe('two');
    const kept = readdirSync(dir).filter((n) => n.startsWith('config.json.corrupt-'));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(dir, kept[0]!), 'utf8')).toBe('{"token": "abc", "por');
    // The good backup was not replaced by the broken file.
    expect(Config.load(`${configPath}.bak`).layoutMode).toBe('two');
    // ...and the restore is reported, for the notice in the app.
    expect(configRestoredAtStart()).toEqual({ keptAs: join(dir, kept[0]!) });
  });

  it('reports no restore on a normal start', () => {
    Config.bootstrap(configPath);
    Config.update(configPath, { layoutMode: 'two' });
    writeFileSync(configPath, '{"token": "abc", "por');
    Config.bootstrap(configPath);
    expect(configRestoredAtStart()).not.toBeNull();
    Config.bootstrap(configPath);
    expect(configRestoredAtStart()).toBeNull();
  });

  it('valid JSON that is not a settings object is restored from .bak too', () => {
    Config.bootstrap(configPath);
    const saved = Config.update(configPath, { layoutMode: 'two' });
    Config.update(configPath, { layoutMode: 'two' });
    for (const junk of ['null', '[]', '5']) {
      writeFileSync(configPath, junk);
      expect(Config.bootstrap(configPath).token).toBe(saved.token);
    }
  });

  it('a config.json that only cannot be read is never replaced by the older backup', () => {
    Config.bootstrap(configPath);
    Config.update(configPath, { layoutMode: 'two' });
    const bak = readFileSync(`${configPath}.bak`, 'utf8');
    // A folder in its place reads as an error, not as broken text.
    rmSync(configPath);
    mkdirSync(configPath);
    expect(() => Config.bootstrap(configPath)).toThrow(/config file not found/);
    expect(readFileSync(`${configPath}.bak`, 'utf8')).toBe(bak);
    expect(readdirSync(dir).filter((n) => n.startsWith('config.json.corrupt-'))).toEqual([]);
  });

  it('a save whose swap fails and that has no backup leaves the current file untouched', () => {
    Config.bootstrap(configPath);
    const before = readFileSync(configPath, 'utf8');
    mkdirSync(`${configPath}.bak`); // the backup copy cannot be made
    const locked = (): never => { throw Object.assign(new Error('locked'), { code: 'EPERM' }); };
    expect(() => Config.update(configPath, { layoutMode: 'two' }, { rename: locked })).toThrow(/locked/);
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(readdirSync(dir).filter((n) => n.includes('.tmp'))).toEqual([]);
  });

  it('a save whose swap fails writes in place once the backup is made', () => {
    Config.bootstrap(configPath);
    const before = readFileSync(configPath, 'utf8');
    const locked = (): never => { throw Object.assign(new Error('locked'), { code: 'EPERM' }); };
    Config.update(configPath, { layoutMode: 'two' }, { rename: locked });
    expect(Config.load(configPath).layoutMode).toBe('two');
    expect(readFileSync(`${configPath}.bak`, 'utf8')).toBe(before);
    expect(readdirSync(dir).filter((n) => n.includes('.tmp'))).toEqual([]);
  });

  it('start still fails clearly when neither the file nor .bak can be read', () => {
    writeFileSync(configPath, '{broken');
    expect(() => Config.bootstrap(configPath)).toThrow(/failed to parse config/);
    writeFileSync(`${configPath}.bak`, '{also broken');
    expect(() => Config.bootstrap(configPath)).toThrow(/failed to parse config/);
    expect(readFileSync(configPath, 'utf8')).toBe('{broken');
  });
});

describe('readConfigText', () => {
  const failing = (code: string, times: number): { read: (p: string) => string; calls: () => number } => {
    let n = 0;
    return {
      read: () => {
        n++;
        if (n <= times) throw Object.assign(new Error(code), { code });
        return 'text';
      },
      calls: () => n,
    };
  };

  it('waits out a file another program holds for a moment', () => {
    const f = failing('EBUSY', 2);
    expect(readConfigText('x', f.read)).toBe('text');
    expect(f.calls()).toBe(3);
  });

  it('gives up after a few tries', () => {
    const f = failing('EPERM', 99);
    expect(() => readConfigText('x', f.read)).toThrow('EPERM');
    expect(f.calls()).toBe(5);
  });

  it('does not retry a missing file', () => {
    const f = failing('ENOENT', 99);
    expect(() => readConfigText('x', f.read)).toThrow('ENOENT');
    expect(f.calls()).toBe(1);
  });
});
