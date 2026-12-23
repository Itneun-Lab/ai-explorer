/**
 * Web Push without a library: payload encryption (RFC 8291, "aes128gcm" of
 * RFC 8188) and VAPID authorization (RFC 8292), on node:crypto only.
 * Checked byte for byte against RFC 8291 Appendix A in webPush.test.ts.
 */
import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto';
import { request as httpsRequest } from 'node:https';

export function b64u(buf: Uint8Array): string { return Buffer.from(buf).toString('base64url'); }
export function fromB64u(s: string): Buffer { return Buffer.from(s, 'base64url'); }

export interface PushKeys { p256dh: string; auth: string }
export interface PushSubscriptionLike { endpoint: string; keys: PushKeys }
/** base64url: publicKey = 65-byte uncompressed P-256 point, privateKey = 32-byte scalar. */
export interface VapidKeys { publicKey: string; privateKey: string }

const RECORD_SIZE = 4096;
const HEADER_LEN = 16 + 4 + 1 + 65;
/** Push services take about 4 KB of body; keep header + record + tag inside it. */
export const MAX_PAYLOAD = RECORD_SIZE - HEADER_LEN - 1 - 16;

function hkdf(ikm: Buffer, salt: Buffer, info: Buffer, len: number): Buffer {
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, len));
}

function checkUaKeys(uaPublic: Buffer, auth: Buffer): void {
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('push subscription p256dh is not an uncompressed P-256 point');
  if (auth.length !== 16) throw new Error('push subscription auth secret is not 16 bytes');
}

export function deriveKeys(o: { asPrivate: Buffer; uaPublic: Buffer; auth: Buffer; salt: Buffer }) {
  checkUaKeys(o.uaPublic, o.auth);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(o.asPrivate);
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(o.uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), o.uaPublic, asPublic]);
  const ikm = hkdf(ecdhSecret, o.auth, keyInfo, 32);
  const cek = hkdf(ikm, o.salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, o.salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  return { asPublic, ecdhSecret, ikm, cek, nonce };
}

/** One-record aes128gcm body: header (salt, rs, keyid = sender public key) then the sealed record. */
export function encryptPayload(plaintext: Buffer, keys: PushKeys, fixed?: { asPrivate?: Buffer; salt?: Buffer }): Buffer {
  if (plaintext.length > MAX_PAYLOAD) throw new Error(`push payload over ${MAX_PAYLOAD} bytes`);
  const uaPublic = fromB64u(keys.p256dh);
  const auth = fromB64u(keys.auth);
  checkUaKeys(uaPublic, auth);
  const salt = fixed?.salt ?? randomBytes(16);
  let asPrivate = fixed?.asPrivate;
  if (!asPrivate) { const e = createECDH('prime256v1'); e.generateKeys(); asPrivate = e.getPrivateKey(); }
  const k = deriveKeys({ asPrivate, uaPublic, auth, salt });
  const header = Buffer.alloc(HEADER_LEN);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = 65;
  k.asPublic.copy(header, 21);
  const cipher = createCipheriv('aes-128-gcm', k.cek, k.nonce);
  const sealed = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  return Buffer.concat([header, sealed]);
}

export function generateVapidKeys(): VapidKeys {
  const e = createECDH('prime256v1');
  e.generateKeys();
  const d = e.getPrivateKey();
  const priv = d.length === 32 ? d : Buffer.concat([Buffer.alloc(32 - d.length), d]);
  return { publicKey: b64u(e.getPublicKey()), privateKey: b64u(priv) };
}

/** `vapid t=<ES256 JWT>, k=<public key>` for the push service that owns `endpoint`. */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now = Date.now()): string {
  const pub = fromB64u(keys.publicKey);
  const jwk = { kty: 'EC', crv: 'P-256', d: keys.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) };
  const head = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(Buffer.from(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub: subject,
  })));
  const sig = sign('sha256', Buffer.from(`${head}.${claims}`), { key: createPrivateKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${keys.publicKey}`;
}

export const VAPID_SUBJECT = 'mailto:remote@ai-explorer.invalid';

export interface PushRequest { url: string; headers: Record<string, string>; body: Buffer }

export function pushRequest(sub: PushSubscriptionLike, payload: Buffer, vapid: VapidKeys,
  o: { ttlSeconds?: number; now?: number } = {}): PushRequest {
  const url = new URL(sub.endpoint);
  if (url.protocol !== 'https:') throw new Error('push endpoint is not https');
  const body = encryptPayload(payload, sub.keys);
  return {
    url: sub.endpoint,
    body,
    headers: {
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(body.length),
      TTL: String(o.ttlSeconds ?? 24 * 3600),
      Urgency: 'high',
      Authorization: vapidAuthorization(sub.endpoint, vapid, VAPID_SUBJECT, o.now),
    },
  };
}

/** https.request, or a stand-in in tests. */
export type PushRequester = typeof httpsRequest;

/** POSTs it; resolves with the push service's status (201 = taken, 404/410 =
 *  subscription gone) as soon as that arrives — the body is not needed, and a
 *  body cut off half way never ends. Settles within `timeoutMs` in any case. */
export function sendPushRequest(r: PushRequest, timeoutMs = 15_000, request: PushRequester = httpsRequest): Promise<number> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = request(r.url, { method: 'POST', headers: r.headers, timeout: timeoutMs }, (res) => {
      res.on('error', () => { /* cut off after the status came */ });
      res.resume();
      settle(() => resolve(res.statusCode ?? 0));
    });
    const timer = setTimeout(() => settle(() => {
      req.destroy();
      reject(new Error('push request timed out'));
    }), timeoutMs);
    req.on('timeout', () => req.destroy(new Error('push request timed out')));
    req.on('error', (err) => settle(() => reject(err)));
    req.end(r.body);
  });
}
