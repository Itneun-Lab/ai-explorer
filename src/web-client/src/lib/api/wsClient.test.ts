import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stubHost, unstubHost } from '../testHost';
import { WsClient } from './wsClient';
import type { ServerWsMsg } from './types';

let host: ReturnType<typeof stubHost>;
beforeEach(() => { host = stubHost(); });
afterEach(unstubHost);

/** Connected, with the stream open (it opens on the next microtask). */
async function connected(): Promise<WsClient> {
  const c = new WsClient();
  c.connect();
  await Promise.resolve();
  return c;
}

describe('WsClient', () => {
  it('queues messages sent before the stream opens and flushes them then', async () => {
    const c = new WsClient();
    c.connect();
    c.connect(); // one stream only
    c.send({ t: 'attach', sid: 's-1' });
    expect(host.sent).toEqual([]);
    await Promise.resolve();
    expect(host.openStream).toHaveBeenCalledTimes(1);
    expect(host.sent.map((r) => JSON.parse(r))).toEqual([{ t: 'attach', sid: 's-1' }]);
  });

  it('routes server messages to subscribers by session id; unsubscribe stops them', async () => {
    const c = await connected();
    const a: ServerWsMsg[] = [];
    const b: ServerWsMsg[] = [];
    c.subscribe('sess-a', (m) => a.push(m));
    const off = c.subscribe('sess-b', (m) => b.push(m));
    host.deliver({ t: 'event', sid: 'sess-a', seq: 1, ts: 1, kind: 'output', payload: { data: 'a' } });
    host.deliver({ t: 'replay-end', sid: 'sess-b' });
    off();
    host.deliver({ t: 'replay-end', sid: 'sess-b' });
    expect(a).toHaveLength(1);
    expect(b).toEqual([{ t: 'replay-end', sid: 'sess-b' }]);
  });

  it('messages without a sid go to the global handlers, errors to onError, broken JSON nowhere', async () => {
    const c = await connected();
    const global: ServerWsMsg[] = [];
    const errors: ServerWsMsg[] = [];
    c.onGlobal((m) => global.push(m));
    c.onError((m) => errors.push(m));
    host.deliver({ t: 'sessions-changed' });
    host.deliver({ t: 'error', code: 'oops', message: 'something' });
    host.deliver('not json');
    expect(global).toEqual([{ t: 'sessions-changed' }]);
    expect(errors).toHaveLength(1);
  });

  it('one handler that throws does not keep the message from the others', async () => {
    const c = await connected();
    const got: ServerWsMsg[] = [];
    c.subscribe('s', () => { throw new Error('boom'); });
    c.subscribe('s', (m) => got.push(m));
    c.onGlobal(() => { throw new Error('boom'); });
    c.onGlobal((m) => got.push(m));
    host.deliver({ t: 'replay-end', sid: 's' });
    host.deliver({ t: 'sessions-changed' });
    expect(got).toHaveLength(2);
  });

  it('outside the app there is no bridge: connecting says so', () => {
    unstubHost();
    expect(() => new WsClient().connect()).toThrow(/bridge/);
  });
});
