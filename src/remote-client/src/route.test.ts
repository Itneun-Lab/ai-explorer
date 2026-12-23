import { afterEach, describe, expect, it } from 'vitest';
import { clearPairHash, pairCodeFromHash, parseRoute, tabHref } from './route';

afterEach(() => { history.replaceState(null, '', '#/'); });

describe('pairing links', () => {
  it('parseRoute treats #/pair/<code> as the list, tab links still work', () => {
    expect(parseRoute('#/pair/123456')).toEqual({ kind: 'list' });
    expect(parseRoute(tabHref('abc'))).toEqual({ kind: 'tab', id: 'abc' });
  });

  it('pairCodeFromHash takes exactly six digits', () => {
    expect(pairCodeFromHash('#/pair/123456')).toBe('123456');
    expect(pairCodeFromHash('#/pair/123456/')).toBe('123456');
    expect(pairCodeFromHash('#/pair/12345')).toBeNull();
    expect(pairCodeFromHash('#/pair/1234567')).toBeNull();
    expect(pairCodeFromHash('#/pair/12a456')).toBeNull();
    expect(pairCodeFromHash('#/tab/123456')).toBeNull();
    expect(pairCodeFromHash('')).toBeNull();
  });

  it('clearPairHash replaces the hash with #/ without adding history', () => {
    history.replaceState(null, '', '#/pair/123456');
    const len = history.length;
    clearPairHash();
    expect(location.hash).toBe('#/');
    expect(history.length).toBe(len);
  });
});
