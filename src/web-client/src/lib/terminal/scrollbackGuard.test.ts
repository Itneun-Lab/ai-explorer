import { describe, expect, it } from 'vitest';
import { Csi3JStripper } from './scrollbackGuard';

const ESC = String.fromCharCode(27);
const SEQ = `${ESC}[3J`;

describe('Csi3JStripper', () => {
  it('removes ESC[3J and keeps everything else', () => {
    const f = new Csi3JStripper();
    expect(f.push(`${ESC}[2J${SEQ}hello`)).toBe(`${ESC}[2Jhello`);
  });

  it('removes multiple occurrences in one chunk', () => {
    const f = new Csi3JStripper();
    expect(f.push(`a${SEQ}b${SEQ}c`)).toBe('abc');
  });

  it('handles the sequence split across chunks at every boundary', () => {
    for (let cut = 1; cut < SEQ.length; cut++) {
      const f = new Csi3JStripper();
      const out = f.push(`x${SEQ.slice(0, cut)}`) + f.push(`${SEQ.slice(cut)}y`);
      expect(out).toBe('xy');
    }
  });

  it('re-emits a held prefix that turns out to be a different sequence', () => {
    const f = new Csi3JStripper();
    // ESC[3 held back, next chunk completes ESC[3m (italics) — not 3J.
    const out = f.push(`a${ESC}[3`) + f.push('mb');
    expect(out).toBe(`a${ESC}[3mb`);
  });

  it('passes unrelated escape sequences through untouched', () => {
    const f = new Csi3JStripper();
    const s = `${ESC}[H${ESC}[2J${ESC}[K${ESC}[38;2;1;2;3mtext`;
    expect(f.push(s)).toBe(s);
  });

  it('holds a bare trailing ESC until the next chunk', () => {
    const f = new Csi3JStripper();
    expect(f.push(`ab${ESC}`)).toBe('ab');
    expect(f.push('[K')).toBe(`${ESC}[K`);
  });
});
