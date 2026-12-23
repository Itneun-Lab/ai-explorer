import { afterEach, describe, expect, it } from 'vitest';
import { connect } from 'node:net';
import {
  LINE_MAX, LineSplitter, SignalHub, isCodexHelperTurn, parseSignalLine, randomPipeName, type CliSignal,
} from './signalHub.js';

const line = (o: Record<string, unknown>): string => JSON.stringify({ tab: 'a', cli: 'claude', ev: 'Stop', t: 5, data: {}, ...o });

describe('LineSplitter', () => {
  it('splits lines and keeps the part after the last newline for the next chunk', () => {
    const s = new LineSplitter();
    expect(s.push('one\ntwo\nthr')).toEqual(['one', 'two']);
    expect(s.push('ee\nfour')).toEqual(['three']);
    expect(s.push('\n')).toEqual(['four']);
  });

  it('a line cut off with no newline never comes out', () => {
    const s = new LineSplitter();
    expect(s.push('{"tab":"a","cli":"cla')).toEqual([]);
  });

  it('skips a line longer than the limit, whole, and goes on with the next', () => {
    const s = new LineSplitter();
    expect(s.push('x'.repeat(LINE_MAX + 1))).toEqual([]);
    expect(s.push('still the same line\nnext\n')).toEqual(['next']);
  });
});

describe('parseSignalLine', () => {
  it('reads what aie-signal.exe writes', () => {
    expect(parseSignalLine(line({ data: { a: 1 } }))).toEqual({ tab: 'a', cli: 'claude', ev: 'Stop', t: 5, data: { a: 1 } });
  });

  it('data that is a string stays one, anything else that is not an object is null', () => {
    expect(parseSignalLine(line({ data: 'raw text' }))?.data).toBe('raw text');
    expect(parseSignalLine(line({ data: null }))?.data).toBeNull();
    expect(parseSignalLine(line({ data: [1] }))?.data).toBeNull();
  });

  it('drops what is not a signal', () => {
    for (const bad of ['', 'not json', '[]', '{"tab":"a"}', line({ cli: 'cursor' }), line({ tab: '' }), line({ ev: '' }), '{broken']) {
      expect(parseSignalLine(bad), bad).toBeNull();
    }
  });
});

describe('isCodexHelperTurn', () => {
  it('knows codex\'s task-title turn, not a real one', () => {
    expect(isCodexHelperTurn({
      'input-messages': ['Generate a concise, single-line task title of at most 36 characters …\n\nUser prompt:\nhi'],
      'last-assistant-message': '{"title":"Say hi"}',
    })).toBe(true);
    expect(isCodexHelperTurn({ 'last-assistant-message': '{"title":"Say hi"}' })).toBe(true);
    expect(isCodexHelperTurn({ 'input-messages': ['Reply with just the word pong.'], 'last-assistant-message': 'pong' })).toBe(false);
    expect(isCodexHelperTurn({ 'last-assistant-message': '{"title":"a","other":1}' })).toBe(false);
    expect(isCodexHelperTurn({ 'last-assistant-message': '{"title": broken' })).toBe(false);
    expect(isCodexHelperTurn('x')).toBe(false);
    expect(isCodexHelperTurn(null)).toBe(false);
  });
});

describe('SignalHub (lines)', () => {
  const tools: Record<string, string> = { a: 'claude', b: 'codex', c: 'agy' };
  const make = (): { hub: SignalHub; got: CliSignal[] } => {
    const hub = new SignalHub({ toolOf: (t) => tools[t] ?? null });
    const got: CliSignal[] = [];
    hub.onSignal((s) => got.push(s));
    return { hub, got };
  };

  it('hands a signal of a known tab to its listeners and marks the tab', () => {
    const { hub, got } = make();
    expect(hub.seen('a')).toBe(false);
    hub.acceptLine(line({}));
    expect(got.map((s) => `${s.tab}/${s.cli}/${s.ev}`)).toEqual(['a/claude/Stop']);
    expect(hub.seen('a')).toBe(true);
  });

  it('drops a tab it does not know, and a CLI that is not the tab\'s', () => {
    const { hub, got } = make();
    hub.acceptLine(line({ tab: 'zzz' }));
    hub.acceptLine(line({ tab: 'a', cli: 'codex' }));
    hub.acceptLine('garbage');
    expect(got).toEqual([]);
    expect(hub.seen('zzz')).toBe(false);
    expect(hub.seen('a')).toBe(false);
  });

  it('forget takes the mark away; a listener that throws does not stop the others', () => {
    const { hub, got } = make();
    hub.onSignal(() => { throw new Error('boom'); });
    hub.onSignal((s) => got.push({ ...s, ev: 'again' }));
    hub.acceptLine(line({}));
    expect(got.map((s) => s.ev)).toEqual(['Stop', 'again']);
    hub.forget('a');
    expect(hub.seen('a')).toBe(false);
  });

  it('traces each accepted signal', () => {
    const traced: string[] = [];
    const hub = new SignalHub({ toolOf: () => 'claude', trace: (l) => traced.push(l) });
    hub.acceptLine(line({}));
    expect(JSON.parse(traced[0]!)).toMatchObject({ tab: 'a', ev: 'Stop' });
  });
});

describe('SignalHub (the pipe)', () => {
  let hub: SignalHub | null = null;
  afterEach(() => { hub?.stop(); hub = null; });

  const send = (name: string, chunks: string[]): Promise<void> => new Promise((resolve, reject) => {
    const sock = connect(name);
    sock.once('error', reject);
    sock.once('connect', () => {
      let i = 0;
      const next = (): void => {
        if (i >= chunks.length) { sock.end(resolve); return; }
        sock.write(chunks[i++]!, () => setTimeout(next, 15));
      };
      next();
    });
  });

  it('takes lines split across writes and connections, and drops the cut-off one', async () => {
    hub = new SignalHub({ toolOf: () => 'claude', pipeName: randomPipeName() });
    const got: CliSignal[] = [];
    hub.onSignal((s) => got.push(s));
    const name = await hub.start();
    expect(name).toBe(hub.pipePath);
    expect(name).toMatch(/^\\\\\.\\pipe\\ai-explorer-signal-/);
    const l1 = line({ ev: 'SessionStart', data: { session_id: '한글' } });
    const l2 = line({ ev: 'Stop' });
    await send(name!, [l1.slice(0, 20), l1.slice(20) + '\n' + l2.slice(0, 10), l2.slice(10) + '\n']);
    await send(name!, [line({ ev: 'UserPromptSubmit' }).slice(0, 25)]);   // never finished
    await send(name!, ['not a signal\n', line({ ev: 'PermissionRequest' }) + '\n']);
    await new Promise((r) => setTimeout(r, 100));
    expect(got.map((s) => s.ev)).toEqual(['SessionStart', 'Stop', 'PermissionRequest']);
    expect(got[0]!.data).toEqual({ session_id: '한글' });
  });

  it('each hub has a name of its own', () => {
    expect(randomPipeName()).not.toBe(randomPipeName());
  });
});
