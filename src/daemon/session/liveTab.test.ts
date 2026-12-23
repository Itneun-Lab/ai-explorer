import { describe, expect, it } from 'vitest';
import type { EventLog } from '../store/EventLog.js';
import { LiveTab, TabRegistry } from './liveTab.js';

const tab = (id = 't1', ptyId = 'pty-1'): LiveTab => {
  const t = new LiveTab(id, 'claude', {} as EventLog);
  t.ptyId = ptyId;
  return t;
};

describe('LiveTab.notePasteMode', () => {
  const ON = '\x1b[?2004h';
  const OFF = '\x1b[?2004l';

  it('follows the last on/off the CLI set', () => {
    const t = tab();
    expect(t.pasteMode).toBeUndefined();
    t.notePasteMode(`hello${ON}`);
    expect(t.pasteMode).toBe(true);
    t.notePasteMode(`${OFF}bye${ON}${OFF}`);
    expect(t.pasteMode).toBe(false);
  });

  it('reads a sequence split across two chunks', () => {
    const t = tab();
    t.notePasteMode('text \x1b[?20');
    expect(t.pasteMode).toBeUndefined();
    t.notePasteMode('04h more');
    expect(t.pasteMode).toBe(true);
  });

  it('ignores output with no sequence in it', () => {
    const t = tab();
    t.notePasteMode('plain text, no escapes at all');
    expect(t.pasteMode).toBeUndefined();
  });
});

describe('LiveTab waits', () => {
  it('cancelWaits resolves each wait with false and forgets them', async () => {
    const t = tab();
    expect(t.hadWaits()).toBe(false);
    const done: boolean[] = [];
    t.waits = new Set([() => { done.push(false); }, () => { done.push(false); }]);
    expect(t.hadWaits()).toBe(true);
    t.cancelWaits();
    expect(done).toEqual([false, false]);
    expect(t.waits).toBeNull();
    expect(() => t.cancelWaits()).not.toThrow();
  });
});

describe('TabRegistry', () => {
  it('finds a tab by session and by PTY once it is added', () => {
    const r = new TabRegistry();
    const t = tab();
    expect(r.live('t1')).toBeUndefined();
    r.add(t);
    expect(r.live('t1')).toBe(t);
    expect(r.held('t1')).toBe(t);
    expect(r.sidOfPty('pty-1')).toBe('t1');
    expect(r.liveTabs()).toEqual([t]);
    expect(r.size).toBe(1);
  });

  it('unmap: no longer live and not found by its PTY, still held until dropped', () => {
    const r = new TabRegistry();
    const t = tab();
    r.add(t);
    r.unmap(t);
    expect(r.live('t1')).toBeUndefined();
    expect(r.sidOfPty('pty-1')).toBeUndefined();
    expect(r.liveTabs()).toEqual([]);
    expect(r.held('t1')).toBe(t);
    r.drop(t);
    expect(r.held('t1')).toBeUndefined();
    expect(r.size).toBe(0);
  });

  it('drop leaves a different tab under the same id alone', () => {
    const r = new TabRegistry();
    const a = tab();
    const b = tab();
    r.add(b);
    r.drop(a);
    expect(r.held('t1')).toBe(b);
  });

  it('keeps the order the tabs started in, and clear empties it all', () => {
    const r = new TabRegistry();
    const a = tab('a', 'pa');
    const b = tab('b', 'pb');
    r.add(a);
    r.add(b);
    expect(r.liveTabs().map((t) => t.id)).toEqual(['a', 'b']);
    r.clear();
    expect(r.size).toBe(0);
    expect(r.sidOfPty('pa')).toBeUndefined();
    expect([a.live, b.live]).toEqual([false, false]);
  });
});
