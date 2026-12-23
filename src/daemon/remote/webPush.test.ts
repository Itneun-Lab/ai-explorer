import { describe, it, expect, vi, afterEach } from 'vitest';
import { createPublicKey, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { b64u, fromB64u, encryptPayload, deriveKeys, generateVapidKeys, vapidAuthorization, pushRequest, sendPushRequest, type PushRequester } from './webPush.js';

/** An https.request stand-in: `respond` answers, `fail` errors; nothing goes out. */
function fakeRequester() {
  const em = new EventEmitter();
  const req = Object.assign(em, {
    destroyed: false,
    end: vi.fn(),
    destroy(this: { destroyed: boolean }, err?: Error): void { this.destroyed = true; if (err) em.emit('error', err); },
  });
  let onRes: ((res: EventEmitter & { statusCode: number; resume(): void }) => void) | null = null;
  const request = ((_url: string, _opts: unknown, cb: typeof onRes) => { onRes = cb; return req; }) as unknown as PushRequester;
  return {
    request,
    req,
    /** Status and headers arrive; the body may never end. */
    respond(status: number): EventEmitter {
      const res = Object.assign(new EventEmitter(), { statusCode: status, resume: vi.fn() });
      onRes!(res);
      return res;
    },
  };
}
const REQ = { url: 'https://fcm.googleapis.com/fcm/send/x', body: Buffer.from('b'), headers: {} };

describe('sending a push request', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('settles with the status as soon as it arrives, even if the body is cut off', async () => {
    const f = fakeRequester();
    const p = sendPushRequest(REQ, 15_000, f.request);
    const res = f.respond(201);
    res.emit('aborted');
    res.emit('error', new Error('aborted'));
    await expect(p).resolves.toBe(201);
    expect(f.req.end).toHaveBeenCalledWith(REQ.body);
  });

  it('gives up after the time limit when nothing comes back', async () => {
    vi.useFakeTimers();
    const f = fakeRequester();
    const p = sendPushRequest(REQ, 15_000, f.request);
    const seen = p.catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await seen).toBe('push request timed out');
    expect(f.req.destroyed).toBe(true);
  });

  it('a request error rejects once; later events change nothing', async () => {
    const f = fakeRequester();
    const p = sendPushRequest(REQ, 15_000, f.request);
    f.req.emit('error', new Error('ECONNRESET'));
    f.req.emit('error', new Error('again'));
    await expect(p).rejects.toThrow('ECONNRESET');
  });
});

// RFC 8291 Appendix A.
const V = {
  plaintext: 'V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  ecdh: 'kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs',
  ikm: 'S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg',
  cek: 'oIhVW04MRdy2XN9CiKLxTg',
  nonce: '4h_95klXJ5E_qnoN',
  header: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  ciphertext: '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ',
};

describe('web push payload encryption (RFC 8291)', () => {
  it('derives the same intermediate values as the RFC', () => {
    const k = deriveKeys({ asPrivate: fromB64u(V.asPrivate), uaPublic: fromB64u(V.uaPublic), auth: fromB64u(V.auth), salt: fromB64u(V.salt) });
    expect(b64u(k.ecdhSecret)).toBe(V.ecdh);
    expect(b64u(k.ikm)).toBe(V.ikm);
    expect(b64u(k.cek)).toBe(V.cek);
    expect(b64u(k.nonce)).toBe(V.nonce);
    expect(b64u(k.asPublic)).toBe(V.asPublic);
  });

  it('produces the RFC message byte for byte', () => {
    const body = encryptPayload(fromB64u(V.plaintext), { p256dh: V.uaPublic, auth: V.auth },
      { asPrivate: fromB64u(V.asPrivate), salt: fromB64u(V.salt) });
    // 86-byte header: base64url of the whole is not the two strings joined, so compare bytes.
    expect(b64u(body.subarray(0, 86))).toBe(V.header);
    expect(b64u(body.subarray(86))).toBe(V.ciphertext);
    expect(body.length).toBe(fromB64u(V.header).length + fromB64u(V.ciphertext).length);
  });

  it('uses fresh keys and salt each time by default', () => {
    const sub = { p256dh: V.uaPublic, auth: V.auth };
    const a = encryptPayload(Buffer.from('x'), sub);
    const b = encryptPayload(Buffer.from('x'), sub);
    expect(a.subarray(0, 16).equals(b.subarray(0, 16))).toBe(false);
    expect(a.readUInt32BE(16)).toBe(4096);
    expect(a[20]).toBe(65);
  });

  it('refuses a subscription whose keys are not the right shape', () => {
    expect(() => encryptPayload(Buffer.from('x'), { p256dh: 'AAAA', auth: V.auth })).toThrow();
    expect(() => encryptPayload(Buffer.from('x'), { p256dh: V.uaPublic, auth: 'AAAA' })).toThrow();
  });

  it('refuses a payload too large for one record', () => {
    expect(() => encryptPayload(Buffer.alloc(4000), { p256dh: V.uaPublic, auth: V.auth })).toThrow();
  });
});

describe('VAPID (RFC 8292)', () => {
  it('makes a P-256 key pair: 65-byte public point and 32-byte private scalar', () => {
    const k = generateVapidKeys();
    expect(fromB64u(k.publicKey).length).toBe(65);
    expect(fromB64u(k.publicKey)[0]).toBe(4);
    expect(fromB64u(k.privateKey).length).toBe(32);
  });

  it('signs a token for the push service origin that the public key verifies', () => {
    const keys = generateVapidKeys();
    const now = 1_800_000_000_000;
    const h = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', keys, 'mailto:remote@ai-explorer.invalid', now);
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(h);
    expect(m).not.toBeNull();
    const [head = '', claims = '', sig = ''] = (m?.[1] ?? '').split('.');
    expect(JSON.parse(fromB64u(head).toString())).toEqual({ typ: 'JWT', alg: 'ES256' });
    const c = JSON.parse(fromB64u(claims).toString());
    expect(c.aud).toBe('https://fcm.googleapis.com');
    expect(c.exp).toBe(Math.floor(now / 1000) + 12 * 3600);
    expect(c.sub).toBe('mailto:remote@ai-explorer.invalid');
    expect(m![2]).toBe(keys.publicKey);
    const pub = fromB64u(keys.publicKey);
    const jwk = { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) };
    const ok = verify('sha256', Buffer.from(`${head}.${claims}`), { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, fromB64u(sig));
    expect(ok).toBe(true);
  });
});

describe('push request', () => {
  it('builds an encrypted POST with the web push headers', () => {
    const keys = generateVapidKeys();
    const r = pushRequest({ endpoint: 'https://push.example/x/1', keys: { p256dh: V.uaPublic, auth: V.auth } },
      Buffer.from('{"t":1}'), keys, { ttlSeconds: 3600, now: 1_800_000_000_000 });
    expect(r.url).toBe('https://push.example/x/1');
    expect(r.headers['Content-Encoding']).toBe('aes128gcm');
    expect(r.headers['Content-Type']).toBe('application/octet-stream');
    expect(r.headers.TTL).toBe('3600');
    expect(r.headers.Urgency).toBe('high');
    expect(r.headers.Authorization?.startsWith('vapid t=')).toBe(true);
    expect(r.headers['Content-Length']).toBe(String(r.body.length));
  });

  it('refuses an endpoint that is not https', () => {
    const keys = generateVapidKeys();
    expect(() => pushRequest({ endpoint: 'http://push.example/x', keys: { p256dh: V.uaPublic, auth: V.auth } }, Buffer.from('x'), keys)).toThrow();
  });
});
