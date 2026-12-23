import { describe, expect, it } from 'vitest';
import {
  clampFontSize, clampLineHeight, normalizeFontFamily,
  DEFAULT_TERMINAL_FONT_SIZE, DEFAULT_TERMINAL_LINE_HEIGHT, DEFAULT_TERMINAL_FONT_FAMILY,
} from './appearance';

// Ranges ported from the Electron build (shared/constants.ts): size 8–32
// default 14, lineHeight 0.8–2.0 default 1.0.

describe('clampFontSize', () => {
  it('passes a sane value through, rounded to an integer', () => {
    expect(clampFontSize(16)).toBe(16);
    expect(clampFontSize(15.6)).toBe(16);
  });

  it('clamps below 8 and above 32', () => {
    expect(clampFontSize(4)).toBe(8);
    expect(clampFontSize(64)).toBe(32);
  });

  it('falls back to the default on undefined/NaN', () => {
    expect(clampFontSize(undefined)).toBe(DEFAULT_TERMINAL_FONT_SIZE);
    expect(clampFontSize(Number.NaN)).toBe(DEFAULT_TERMINAL_FONT_SIZE);
  });
});

describe('clampLineHeight', () => {
  it('passes a sane value through with 2-decimal precision', () => {
    expect(clampLineHeight(1.2)).toBe(1.2);
    expect(clampLineHeight(1.234)).toBe(1.23);
  });

  it('clamps below 0.8 and above 2.0', () => {
    expect(clampLineHeight(0.1)).toBe(0.8);
    expect(clampLineHeight(5)).toBe(2.0);
  });

  it('falls back to the default on undefined/NaN', () => {
    expect(clampLineHeight(undefined)).toBe(DEFAULT_TERMINAL_LINE_HEIGHT);
    expect(clampLineHeight(Number.NaN)).toBe(DEFAULT_TERMINAL_LINE_HEIGHT);
  });
});

describe('normalizeFontFamily', () => {
  it('keeps a non-empty family as-is (trimmed)', () => {
    expect(normalizeFontFamily('  "Cascadia Code", monospace ')).toBe('"Cascadia Code", monospace');
  });

  it('falls back to the default on empty/whitespace/undefined', () => {
    expect(normalizeFontFamily('')).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
    expect(normalizeFontFamily('   ')).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
    expect(normalizeFontFamily(undefined)).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
  });

  it('falls back to the default on a value that is not text (hand-edited config.json)', () => {
    expect(normalizeFontFamily(42 as unknown as string)).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
    expect(normalizeFontFamily(null as unknown as string)).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
  });
});
