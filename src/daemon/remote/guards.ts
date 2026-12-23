/**
 * Request checks for the remote server. Loopback alone is not enough: other
 * programs on this PC, any browser page (DNS rebinding), and `tailscale serve`
 * all arrive from 127.0.0.1. So every request must name an expected Host,
 * every POST and WebSocket must come from the same origin, and everything
 * past pairing needs a device token cookie.
 */
export const COOKIE = 'aie_remote';
const YEAR_S = 365 * 24 * 3600;
const TS_NET = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+\.ts\.net$/;

export function hostAllowed(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const h = host.toLowerCase();
  if (h === `127.0.0.1:${port}` || h === `localhost:${port}`) return true;
  const name = h.endsWith(':443') ? h.slice(0, -4) : h;
  return TS_NET.test(name);
}

export function originAllowed(origin: string | undefined, host: string): boolean {
  if (!origin || origin === 'null') return false;
  let u: URL;
  try { u = new URL(origin); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const h = host.toLowerCase();
  const plain = h.endsWith(':443') ? h.slice(0, -4) : h;
  return u.host.toLowerCase() === plain;
}

/** Push services of the browsers that do Web Push: Chrome·Samsung·Opera·Whale
 *  (FCM, also handed out under google.com hosts such as jmt17.google.com),
 *  Firefox (Mozilla), Edge (WNS), Safari (Apple). A paired device names the
 *  address the PC posts to, so only these hosts are taken — not a LAN or
 *  tailnet address of the device's choosing. */
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)*notify\.windows\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/,
];

export function pushEndpointAllowed(endpoint: string): boolean {
  let u: URL;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || u.port !== '' || u.username !== '' || u.password !== '') return false;
  const h = u.hostname.toLowerCase();
  if (PUSH_HOSTS.some((r) => r.test(h))) return true;
  // FCM under a google.com host: only its push paths, so a device cannot aim
  // the PC's POSTs at other Google services (Apps Script, Docs, ...).
  return GOOGLE_HOST.test(h) && FCM_PATH.test(u.pathname);
}

const GOOGLE_HOST = /^[a-z0-9-]+\.google\.com$/;
const FCM_PATH = /^\/(fcm\/send|wp)\/[^/]+$/;

/** The host of a push address, to name it when it is refused (never the
 *  path: that is the subscription's secret). Null when it is no URL. */
export function pushEndpointHost(endpoint: string): string | null {
  try { return new URL(endpoint).hostname.toLowerCase() || null; } catch { return null; }
}

export function readCookie(header: string | undefined): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === COOKIE) {
      const v = part.slice(i + 1).trim();
      return v || null;
    }
  }
  return null;
}

export function tokenCookie(token: string): string {
  return `${COOKIE}=${token}; Path=/; Max-Age=${YEAR_S}; HttpOnly; Secure; SameSite=Strict`;
}

export function clearedCookie(): string {
  return `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
}
