/**
 * Is the remote address a loopback connection?
 *
 * The daemon has no network clients: the Electron renderer reaches it over
 * IPC (server.inject, which reports 127.0.0.1) and nothing listens. Every
 * request is still checked, so a listener added by mistake could not expose
 * the API.
 */
export function isLoopback(remoteAddress: string | undefined | null): boolean {
  if (!remoteAddress) return false;
  // Strip IPv6 zone id ("fe80::1%eth0") and IPv4-mapped IPv6 prefix.
  const normalized = remoteAddress.replace(/%.*$/, '').replace(/^::ffff:/, '');
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}
