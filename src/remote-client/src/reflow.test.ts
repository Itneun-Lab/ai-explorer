import { describe, expect, it } from 'vitest';
import { reflow, type BufferLike, type LineLike } from './reflow';

/** A row of a fake buffer: its cells as a string, padded to `cols` like xterm does. */
function row(text: string, cols: number, isWrapped = false): LineLike {
  const padded = text.padEnd(cols, ' ');
  return {
    isWrapped,
    translateToString: (trimRight?: boolean) => (trimRight ? padded.replace(/ +$/, '') : padded),
  };
}

function buf(lines: LineLike[]): BufferLike {
  return { length: lines.length, getLine: (i) => lines[i] };
}

describe('reflow', () => {
  it('returns an empty string for an empty buffer', () => {
    expect(reflow(buf([]))).toBe('');
  });

  it('keeps unwrapped lines apart and trims their trailing spaces', () => {
    expect(reflow(buf([row('hello', 10), row('world  ', 10)]))).toBe('hello\nworld');
  });

  it('joins a wrapped line onto the previous one', () => {
    expect(reflow(buf([row('abcdefghij', 10), row('klm', 10, true)]))).toBe('abcdefghijklm');
  });

  it('keeps a space that sits at the wrap boundary', () => {
    // "hello world" wrapped at 6 columns: the space is the last cell of row 1.
    expect(reflow(buf([row('hello ', 6), row('world', 6, true)]))).toBe('hello world');
  });

  it('joins several wrapped rows into one logical line', () => {
    expect(reflow(buf([row('aaaa', 4), row('bbbb', 4, true), row('cc', 4, true), row('next', 4)])))
      .toBe('aaaabbbbcc\nnext');
  });

  it('drops trailing empty lines but keeps empty lines in the middle', () => {
    expect(reflow(buf([row('a', 5), row('', 5), row('b', 5), row('', 5), row('   ', 5)]))).toBe('a\n\nb');
  });

  it('treats a wrapped first row (its start scrolled away) as a line of its own', () => {
    expect(reflow(buf([row('tail', 5, true), row('x', 5)]))).toBe('tail\nx');
  });

  it('skips rows the buffer cannot give', () => {
    const lines = [row('a', 3), row('b', 3)];
    expect(reflow({ length: 3, getLine: (i) => lines[i] })).toBe('a\nb');
  });

  it('drops the blank padding cell xterm leaves when a wide character wraps', () => {
    // 5 columns, "가나다": 가(2) 나(2) then 다(2) does not fit in the last cell,
    // so xterm leaves that cell empty (no chars) and wraps.
    const first: LineLike = {
      isWrapped: false,
      length: 5,
      translateToString: (trimRight?: boolean) => (trimRight ? '가나' : '가나 '),
      getCell: (x: number) => (x === 4 ? { getChars: () => '', getWidth: () => 1 } : undefined),
    };
    const second: LineLike = {
      isWrapped: true,
      length: 5,
      translateToString: (trimRight?: boolean) => (trimRight ? '다' : '다   '),
    };
    expect(reflow(buf([first, second]))).toBe('가나다');
  });

  it('keeps a real space in the last cell when the next row is wrapped', () => {
    const first: LineLike = {
      isWrapped: false,
      length: 3,
      translateToString: () => 'ab ',
      getCell: (x: number) => (x === 2 ? { getChars: () => ' ', getWidth: () => 1 } : undefined),
    };
    expect(reflow(buf([first, row('cd', 3, true)]))).toBe('ab cd');
  });
});
