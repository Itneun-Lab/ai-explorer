import { afterEach, describe, expect, it } from 'vitest';
import { systemRoot } from './systemRoot.js';

const saved = process.env['SystemRoot'];
afterEach(() => {
  if (saved === undefined) delete process.env['SystemRoot'];
  else process.env['SystemRoot'] = saved;
});

const DEFAULT = String.raw`C:\Windows`;

describe('systemRoot', () => {
  it('uses SystemRoot when set', () => {
    process.env['SystemRoot'] = 'D:/Win';
    expect(systemRoot()).toBe('D:/Win');
  });

  it('falls back when SystemRoot is missing or empty (never a relative path)', () => {
    delete process.env['SystemRoot'];
    expect(systemRoot()).toBe(DEFAULT);
    process.env['SystemRoot'] = '';
    expect(systemRoot()).toBe(DEFAULT);
  });
});
