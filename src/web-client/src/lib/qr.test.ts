import { describe, expect, it } from 'vitest';
import { qrModel, qrPath, QR_BORDER } from './qr';

describe('qrPath', () => {
  it('draws one rect per horizontal run of dark modules', () => {
    const t = true;
    const f = false;
    const m = qrPath([
      [f, t, t, f],
      [t, f, t, f],
      [f, f, f, f],
      [t, t, t, t],
    ]);
    expect(m.size).toBe(4);
    expect(m.d).toBe('M1 0h2v1h-2zM0 1h1v1h-1zM2 1h1v1h-1zM0 3h4v1h-4z');
  });

  it('an all-light matrix has an empty path', () => {
    expect(qrPath([[false, false], [false, false]])).toEqual({ size: 2, d: '' });
  });
});

describe('qrModel', () => {
  it('encodes text with a quiet zone of light modules', () => {
    const m = qrModel('https://my-pc.tail1234.ts.net/#/pair/123456');
    expect(m).not.toBeNull();
    expect(m!.size).toBeGreaterThan(2 * QR_BORDER + 20);
    expect(m!.d.length).toBeGreaterThan(0);
    // No dark module inside the border: every path starts at x,y >= border.
    for (const s of m!.d.matchAll(/M(\d+) (\d+)h/g)) {
      expect(Number(s[1])).toBeGreaterThanOrEqual(QR_BORDER);
      expect(Number(s[2])).toBeGreaterThanOrEqual(QR_BORDER);
    }
  });
});
