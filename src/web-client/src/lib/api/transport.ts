/**
 * How the web client reaches the daemon.
 *
 * Everything goes over IPC through the preload bridge —
 * `window.aiExplorerHost.daemon` — and the daemon opens no network port.
 */

export interface DaemonResponse {
  status: number;
  body: string;
}

interface HostDaemon {
  request(method: string, url: string, body?: string): Promise<DaemonResponse>;
  openStream(onMessage: (raw: string) => void): { send(raw: string): void; close(): void };
}

function hostDaemon(): HostDaemon {
  const host = typeof window === 'undefined' ? undefined
    : (window as { aiExplorerHost?: { daemon?: HostDaemon } }).aiExplorerHost?.daemon;
  if (!host) throw new Error('the daemon bridge is missing (not inside the app)');
  return host;
}

/** Run one API call. `body` is an already-serialized JSON string. */
export async function daemonRequest(method: string, url: string, body?: string): Promise<DaemonResponse> {
  return hostDaemon().request(method, url, body);
}

export interface StreamHandlers {
  onOpen(): void;
  onMessage(raw: string): void;
}

export interface StreamHandle {
  send(raw: string): void;
  close(): void;
}

/** Open the terminal stream. It opens at once and lives as long as the page. */
export function openDaemonStream(h: StreamHandlers): StreamHandle {
  const s = hostDaemon().openStream(h.onMessage);
  queueMicrotask(h.onOpen);
  return s;
}
