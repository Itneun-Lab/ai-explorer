import { describe, expect, it } from 'vitest';
import { CliUpdateNotice, newlyUpdatable, noticeCheckDue, startupUpdatePlan } from './cliUpdateNotice.js';
import type { ToolVersionInfo } from './toolVersions.js';

const info = (path: string | null, managed: ToolVersionInfo['managed'] = 'npm'): ToolVersionInfo =>
  ({ tool: 'codex', current: '0.40.0', latest: '0.41.0', updateAvailable: true, managed, path });

describe('newlyUpdatable', () => {
  it('is npm’s copy under a folder with a non-ASCII character', () => {
    expect(newlyUpdatable(info('C:\\Users\\홍길동\\AppData\\Roaming\\npm\\codex.cmd'))).toBe(true);
    expect(newlyUpdatable(info('C:\\Users\\José\\AppData\\Roaming\\npm\\codex.cmd'))).toBe(true);
  });

  it('is not an ASCII path: those were updated before as well', () => {
    expect(newlyUpdatable(info('C:\\Users\\hong\\AppData\\Roaming\\npm\\codex.cmd'))).toBe(false);
  });

  it('is not a copy npm doesn’t own, nor one whose path is unknown', () => {
    expect(newlyUpdatable(info('C:\\Users\\홍길동\\.local\\bin\\codex.exe', 'other'))).toBe(false);
    expect(newlyUpdatable(info('C:\\Users\\홍길동\\npm\\codex.cmd', null))).toBe(false);
    expect(newlyUpdatable(info(null))).toBe(false);
  });
});

describe('noticeCheckDue', () => {
  const env = {} as NodeJS.ProcessEnv;
  it('when the startup update is on and the notice not yet answered', () => {
    expect(noticeCheckDue({ autoUpdateOn: true, seen: undefined, installsAllowed: true, env })).toBe(true);
  });

  it('not once answered, nor with the startup update off', () => {
    expect(noticeCheckDue({ autoUpdateOn: true, seen: true, installsAllowed: true, env })).toBe(false);
    expect(noticeCheckDue({ autoUpdateOn: false, seen: undefined, installsAllowed: true, env })).toBe(false);
  });

  it('with installs blocked, only when the VM tests ask for it', () => {
    expect(noticeCheckDue({ autoUpdateOn: true, seen: undefined, installsAllowed: false, env })).toBe(false);
    expect(noticeCheckDue({
      autoUpdateOn: true, seen: undefined, installsAllowed: false, env: { AIE_CLI_NOTICE_CHECK: '1' } as NodeJS.ProcessEnv,
    })).toBe(true);
  });

  it('never under vitest', () => {
    expect(noticeCheckDue({
      autoUpdateOn: true, seen: undefined, installsAllowed: true, env: { VITEST: 'true', AIE_CLI_NOTICE_CHECK: '1' } as NodeJS.ProcessEnv,
    })).toBe(false);
  });
});

describe('startupUpdatePlan', () => {
  it('as before when the notice is not due: check and install, nothing left alone', () => {
    expect(startupUpdatePlan({ autoUpdateOn: true, installsAllowed: true, noticeDue: false }))
      .toEqual({ check: true, leaveAlone: false, checkOnly: false });
  });

  it('notice due: the same check, its CLIs left alone', () => {
    expect(startupUpdatePlan({ autoUpdateOn: true, installsAllowed: true, noticeDue: true }))
      .toEqual({ check: true, leaveAlone: true, checkOnly: false });
  });

  it('installs blocked: a check for the notice only, or none at all', () => {
    expect(startupUpdatePlan({ autoUpdateOn: true, installsAllowed: false, noticeDue: true }))
      .toEqual({ check: true, leaveAlone: true, checkOnly: true });
    expect(startupUpdatePlan({ autoUpdateOn: true, installsAllowed: false, noticeDue: false })).toEqual({ check: false });
  });

  it('nothing with the startup update off', () => {
    expect(startupUpdatePlan({ autoUpdateOn: false, installsAllowed: true, noticeDue: true })).toEqual({ check: false });
  });
});

describe('CliUpdateNotice', () => {
  it('says nothing until set, and nothing once cleared', () => {
    const n = new CliUpdateNotice();
    expect(n.get()).toBeNull();
    n.set(['codex', 'claude']);
    expect(n.get()).toEqual({ tools: ['codex', 'claude'] });
    n.clear();
    expect(n.get()).toBeNull();
  });
});
