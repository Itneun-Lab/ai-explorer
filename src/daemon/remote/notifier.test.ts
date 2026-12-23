import { describe, it, expect, beforeEach } from 'vitest';
import { RemoteNotifier, type NoticePayload } from './notifier.js';

let inUse: boolean;
let unseen: Set<string>;
let sent: NoticePayload[];
let n: RemoteNotifier;

beforeEach(() => {
  inUse = false;
  unseen = new Set();
  sent = [];
  n = new RemoteNotifier({
    pcInUse: () => inUse,
    isUnseen: (id, kind) => unseen.has(`${id}:${kind}`),
    send: (p) => { sent.push(p); },
  });
});

function mark(id: string, name: string, kind: 'done' | 'input') {
  unseen.add(`${id}:${kind}`);
  n.onMark(id, name, kind);
}

describe('RemoteNotifier', () => {
  it('sends at once when the PC is not in use: tab name and state only', () => {
    mark('t1', 'api 서버', 'done');
    mark('t2', '문서', 'input');
    expect(sent).toEqual([
      { title: 'api 서버', body: '✓ 작업이 끝났습니다', tabId: 't1', tag: 't1' },
      { title: '문서', body: '! 확인이 필요합니다', tabId: 't2', tag: 't2' },
    ]);
  });

  it('holds while the PC is in use and sends when it stops being used', () => {
    inUse = true;
    mark('t1', 'A', 'done');
    n.tick();
    expect(sent).toEqual([]);
    inUse = false;
    n.tick();
    expect(sent).toEqual([{ title: 'A', body: '✓ 작업이 끝났습니다', tabId: 't1', tag: 't1' }]);
    n.tick();
    expect(sent).toHaveLength(1);
  });

  it('drops a held notice whose mark was seen on the PC', () => {
    inUse = true;
    mark('t1', 'A', 'done');
    unseen.delete('t1:done');
    inUse = false;
    n.tick();
    expect(sent).toEqual([]);
  });

  it('bundles several held notices into one, in the order they came', () => {
    inUse = true;
    mark('t1', 'A', 'done');
    mark('t2', 'B', 'input');
    mark('t3', 'C', 'done');
    inUse = false;
    n.tick();
    expect(sent).toEqual([{ title: 'AI Explorer 탭 3개', body: 'A ✓, B !, C ✓', tabId: null, tag: 'held' }]);
  });

  it('a later mark on the same held tab replaces the earlier one', () => {
    inUse = true;
    mark('t1', 'A', 'input');
    unseen.delete('t1:input');
    mark('t1', 'A', 'done');
    inUse = false;
    n.tick();
    expect(sent).toEqual([{ title: 'A', body: '✓ 작업이 끝났습니다', tabId: 't1', tag: 't1' }]);
  });

  it('clear() drops what is held (turned off)', () => {
    inUse = true;
    mark('t1', 'A', 'done');
    n.clear();
    inUse = false;
    n.tick();
    expect(sent).toEqual([]);
  });

  it('heldIds lists the tabs waiting, in the order they came, and nothing once sent or cleared', () => {
    expect(n.heldIds()).toEqual([]);
    inUse = true;
    mark('t1', 'A', 'done');
    mark('t2', 'B', 'input');
    mark('t1', 'A', 'input');
    expect(n.heldIds()).toEqual(['t2', 't1']);
    inUse = false;
    n.tick();
    expect(n.heldIds()).toEqual([]);
    inUse = true;
    mark('t3', 'C', 'done');
    n.clear();
    expect(n.heldIds()).toEqual([]);
  });

  it('a long tab name is cut so the notice stays short', () => {
    mark('t1', 'x'.repeat(200), 'done');
    expect(sent[0]?.title.length).toBeLessThanOrEqual(60);
  });
});
