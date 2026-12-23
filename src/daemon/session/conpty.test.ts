import { describe, expect, it } from 'vitest';
import { DA1_REPLY, FirstDa1Answerer } from './conpty.js';

describe('FirstDa1Answerer', () => {
  it('answers the first DA1 query once and drops it from the stream', () => {
    const replies: string[] = [];
    const a = new FirstDa1Answerer((r) => replies.push(r));
    expect(a.filter('\x1b[1t\x1b[c\x1b[?1004h')).toBe('\x1b[1t\x1b[?1004h');
    expect(replies).toEqual([DA1_REPLY]);
    // Later queries belong to the program; xterm answers those.
    expect(a.filter('\x1b[c')).toBe('\x1b[c');
    expect(replies).toHaveLength(1);
  });

  it('stops looking once real output has flowed', () => {
    const replies: string[] = [];
    const a = new FirstDa1Answerer((r) => replies.push(r));
    a.filter('x'.repeat(5000));
    expect(a.filter('\x1b[c')).toBe('\x1b[c');
    expect(replies).toEqual([]);
  });
});
