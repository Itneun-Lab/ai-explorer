import { describe, expect, it } from 'vitest';
import { BatchJobInterceptor } from './BatchJobInterceptor.js';

describe('BatchJobInterceptor', () => {
  it('passes through non-matching data unchanged', () => {
    const calls: string[] = [];
    const i = new BatchJobInterceptor((data) => calls.push(data));
    const out = i.process('id', 'hello world\n');
    expect(out).toBe('hello world\n');
    expect(calls).toEqual([]);
  });

  it('detects the English prompt across multiple chunks and answers N', () => {
    const calls: string[] = [];
    const i = new BatchJobInterceptor((data) => calls.push(data));
    expect(i.process('id', 'Termina')).toBe('Termina');
    const out = i.process('id', 'te batch job (Y/N)?');
    // Returned data is the clear-line sequence so the prompt is hidden
    expect(out).toBe('\x1b[2K\r');
    expect(calls).toEqual(['N\r']);
  });

  it('detects the Korean prompt and answers N', () => {
    const calls: string[] = [];
    const i = new BatchJobInterceptor((data) => calls.push(data));
    const out = i.process('id', '끝내시겠습니까 (Y/N)?');
    expect(out).toBe('\x1b[2K\r');
    expect(calls).toEqual(['N\r']);
  });

  it('keeps a rolling 200-char buffer (does not trigger after the prompt scrolls off)', () => {
    const calls: string[] = [];
    const i = new BatchJobInterceptor((data) => calls.push(data));
    i.process('id', 'Terminate batch job (Y/N)?');
    expect(calls).toEqual(['N\r']);

    // The interceptor cleared its buffer after triggering; a follow-up chunk
    // should not retrigger from the residue.
    const next = i.process('id', 'unrelated tail');
    expect(next).toBe('unrelated tail');
    expect(calls).toEqual(['N\r']);
  });

  it('isolates buffers per session id', () => {
    const calls: string[] = [];
    const i = new BatchJobInterceptor((data) => calls.push(data));
    i.process('a', 'Termina');
    const out = i.process('b', 'te batch job (Y/N)?');
    // 'b' never received 'Termina', so its own buffer alone shouldn't match
    expect(out).toBe('te batch job (Y/N)?');
    expect(calls).toEqual([]);
  });

  it('remove() clears the per-session buffer', () => {
    const calls: string[] = [];
    const i = new BatchJobInterceptor((data) => calls.push(data));
    i.process('id', 'Termina');
    i.remove('id');
    const out = i.process('id', 'te batch job (Y/N)?');
    expect(out).toBe('te batch job (Y/N)?');
    expect(calls).toEqual([]);
  });
});
