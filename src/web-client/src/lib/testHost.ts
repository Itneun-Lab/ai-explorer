import { vi } from 'vitest';

/** Tests: stand in for the app's preload bridge (api/transport.ts). The reply
 *  of every request is `reply`'s; `deliver` feeds the terminal stream. */
export function stubHost(
  reply: (method: string, url: string, body?: string) => { status: number; body: string } | Promise<{ status: number; body: string }>
    = () => ({ status: 200, body: '{}' }),
) {
  const sent: string[] = [];
  let onMessage: (raw: string) => void = () => {};
  const request = vi.fn(async (method: string, url: string, body?: string) => reply(method, url, body));
  const openStream = vi.fn((cb: (raw: string) => void) => {
    onMessage = cb;
    return { send: (raw: string) => { sent.push(raw); }, close: vi.fn() };
  });
  (window as { aiExplorerHost?: unknown }).aiExplorerHost = { daemon: { request, openStream } };
  return { request, openStream, sent, deliver: (msg: unknown) => onMessage(typeof msg === 'string' ? msg : JSON.stringify(msg)) };
}

export function unstubHost(): void {
  delete (window as { aiExplorerHost?: unknown }).aiExplorerHost;
}
