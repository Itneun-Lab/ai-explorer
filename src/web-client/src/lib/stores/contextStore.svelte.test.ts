import { describe, expect, it } from 'vitest';
import { ContextStore } from './contextStore.svelte';
import { contextLabel, contextLevel, contextTitle, tokenShort } from '../contextText';

describe('ContextStore', () => {
  it('a full list replaces what was there; changes add, update and drop (used: null)', () => {
    const s = new ContextStore();
    s.apply({ items: [{ id: 'old', used: 1, window: 200_000, at: 1 }] });
    s.apply({ full: true, items: [{ id: 'a', used: 152_593, window: 200_000, at: 5 }, { id: 'g', used: null, window: null, at: 0 }] });
    expect(s.get('old')).toBeNull();
    expect(s.get('g')).toBeNull();
    expect(s.get('a')).toEqual({ used: 152_593, window: 200_000, at: 5 });
    s.apply({ items: [{ id: 'a', used: 160_000, window: 200_000, at: 6 }, { id: 'b', used: 10, window: null, at: 7 }] });
    expect(s.get('a')?.used).toBe(160_000);
    expect(s.get('b')).toEqual({ used: 10, window: null, at: 7 });
    s.apply({ items: [{ id: 'a', used: null, window: null, at: 0 }] });
    expect(s.get('a')).toBeNull();
  });
});

describe('context text', () => {
  const c = (used: number, window: number | null) => ({ used, window, at: 0 });

  it('abbreviates tokens: k rounded, M with one decimal', () => {
    expect(tokenShort(152_593)).toBe('153k');
    expect(tokenShort(200_000)).toBe('200k');
    expect(tokenShort(499)).toBe('0k');
    expect(tokenShort(1_000_000)).toBe('1M');
    expect(tokenShort(1_200_000)).toBe('1.2M');
  });

  it('label: used / window, or used alone when the window is unknown', () => {
    expect(contextLabel(c(152_593, 200_000))).toBe('153k / 200k');
    expect(contextLabel(c(152_593, null))).toBe('153k');
    expect(contextLabel(c(250_000, 1_000_000))).toBe('250k / 1M');
  });

  it('level: warn from 70%, danger from 90%, ok when the window is unknown', () => {
    expect(contextLevel(c(139_999, 200_000))).toBe('ok');
    expect(contextLevel(c(140_000, 200_000))).toBe('warn');
    expect(contextLevel(c(179_999, 200_000))).toBe('warn');
    expect(contextLevel(c(180_000, 200_000))).toBe('danger');
    expect(contextLevel(c(149_999, null))).toBe('ok');
    expect(contextLevel(c(150_000, null))).toBe('warn');
    expect(contextLevel(c(900_000, null))).toBe('warn');
  });

  it('tooltip carries the exact numbers', () => {
    expect(contextTitle(c(152_593, 200_000))).toBe('대화 컨텍스트(마지막 응답 기준): 152,593 / 200,000 토큰');
    expect(contextTitle(c(152_593, null))).toBe('대화 컨텍스트(마지막 응답 기준): 152,593 토큰');
  });
});
