import { describe, it, expect } from 'vitest';
import { hostAllowed, originAllowed, readCookie, tokenCookie, clearedCookie, COOKIE, pushEndpointAllowed, pushEndpointHost } from './guards.js';

describe('Host check', () => {
  it('takes loopback with our port and Tailscale names', () => {
    expect(hostAllowed('127.0.0.1:58490', 58490)).toBe(true);
    expect(hostAllowed('localhost:58490', 58490)).toBe(true);
    expect(hostAllowed('my-pc.tail1a2b3.ts.net', 58490)).toBe(true);
    expect(hostAllowed('MY-PC.Tail1a2b3.TS.NET:443', 58490)).toBe(true);
  });

  it('refuses everything else (DNS rebinding, other ports, no Host)', () => {
    expect(hostAllowed('evil.example:58490', 58490)).toBe(false);
    expect(hostAllowed('127.0.0.1:3000', 58490)).toBe(false);
    expect(hostAllowed('127.0.0.1', 58490)).toBe(false);
    expect(hostAllowed('ts.net', 58490)).toBe(false);
    expect(hostAllowed('x.ts.net.evil.example', 58490)).toBe(false);
    expect(hostAllowed('my-pc.tail.ts.net:8443', 58490)).toBe(false);
    expect(hostAllowed(undefined, 58490)).toBe(false);
    expect(hostAllowed('', 58490)).toBe(false);
  });
});

describe('Origin check', () => {
  it('needs an origin whose host is the request Host', () => {
    expect(originAllowed('https://my-pc.tail.ts.net', 'my-pc.tail.ts.net')).toBe(true);
    expect(originAllowed('http://127.0.0.1:58490', '127.0.0.1:58490')).toBe(true);
    expect(originAllowed('https://My-PC.tail.ts.net', 'my-pc.tail.ts.net')).toBe(true);
  });

  it('refuses a missing, foreign or odd origin', () => {
    expect(originAllowed(undefined, '127.0.0.1:58490')).toBe(false);
    expect(originAllowed('null', '127.0.0.1:58490')).toBe(false);
    expect(originAllowed('https://evil.example', '127.0.0.1:58490')).toBe(false);
    expect(originAllowed('http://127.0.0.1:3000', '127.0.0.1:58490')).toBe(false);
    expect(originAllowed('file://', '127.0.0.1:58490')).toBe(false);
    expect(originAllowed('not a url', '127.0.0.1:58490')).toBe(false);
  });
});

describe('cookie', () => {
  it('reads our cookie out of a Cookie header', () => {
    expect(readCookie(`a=1; ${COOKIE}=tok-en_1; b=2`)).toBe('tok-en_1');
    expect(readCookie('a=1')).toBeNull();
    expect(readCookie(undefined)).toBeNull();
    expect(readCookie(`${COOKIE}=`)).toBeNull();
  });

  it('sets it HttpOnly, Secure, SameSite=Strict for a year, and clears it', () => {
    expect(tokenCookie('abc')).toBe(`${COOKIE}=abc; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict`);
    expect(clearedCookie()).toBe(`${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`);
  });
});

describe('push endpoints', () => {
  it('takes only the push services of browsers', () => {
    for (const ok of [
      'https://fcm.googleapis.com/fcm/send/abc',
      'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://wns2-bn3p.notify.windows.com/w/?token=abc',
      'https://web.push.apple.com/abc',
      'https://jmt17.google.com/fcm/send/abc',
      'https://jmt17.google.com/wp/abc',
    ]) expect(pushEndpointAllowed(ok), ok).toBe(true);
    for (const no of [
      // Other Google services, or FCM paths with more in them.
      'https://script.google.com/macros/s/abc/exec',
      'https://docs.google.com/fcm/send',
      'https://www.google.com/',
      'https://google.com/fcm/send/abc',
      'https://jmt17.google.com/fcm/send/abc/extra',
      'https://a.b.google.com/fcm/send/abc',
      'https://google.com.evil.example/x',
      'https://evilgoogle.com/x',
      'http://fcm.googleapis.com/fcm/send/abc',
      'https://fcm.googleapis.com:444/x',
      'https://user:pw@fcm.googleapis.com/x',
      'https://fcm.googleapis.com.evil.example/x',
      'https://evilfcm.googleapis.com/x',
      'https://push.services.mozilla.com.evil.example/x',
      'https://127.0.0.1/x',
      'https://my-pc.tail1a2b.ts.net/x',
      'not a url',
    ]) expect(pushEndpointAllowed(no), no).toBe(false);
  });

  it('names only the host of a push address', () => {
    expect(pushEndpointHost('https://Push.Example.com/secret/path?token=x')).toBe('push.example.com');
    expect(pushEndpointHost('not a url')).toBeNull();
  });
});
