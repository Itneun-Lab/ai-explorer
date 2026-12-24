import { describe, expect, it } from 'vitest';
import { hasModelChoice, modelFields, NO_MODEL_CHOICE, sameModelChoice } from './modelChoice';

describe('modelFields (what a new tab adds to its create request)', () => {
  it('adds nothing for the CLI defaults', () => {
    expect(modelFields(NO_MODEL_CHOICE)).toEqual({});
    expect(modelFields(null)).toEqual({});
    expect(modelFields(undefined)).toEqual({});
  });

  it('adds only the parts that are set', () => {
    expect(modelFields({ model: 'opus', effort: null })).toEqual({ model: 'opus' });
    expect(modelFields({ model: null, effort: 'high' })).toEqual({ effort: 'high' });
    expect(modelFields({ model: 'opus', effort: 'high' })).toEqual({ model: 'opus', effort: 'high' });
  });

  it('leaves an unset part out altogether (not null)', () => {
    expect(Object.keys(modelFields({ model: 'opus', effort: null }))).toEqual(['model']);
  });
});

describe('hasModelChoice', () => {
  it('is true for anything but the CLI defaults', () => {
    expect(hasModelChoice(NO_MODEL_CHOICE)).toBe(false);
    expect(hasModelChoice(null)).toBe(false);
    expect(hasModelChoice({})).toBe(false);
    expect(hasModelChoice({ model: 'opus', effort: null })).toBe(true);
    expect(hasModelChoice({ model: null, effort: 'high' })).toBe(true);
  });
});

describe('sameModelChoice', () => {
  it('treats missing and null alike', () => {
    expect(sameModelChoice({ model: null, effort: null }, {})).toBe(true);
    expect(sameModelChoice({ model: 'opus', effort: null }, { model: 'opus' })).toBe(true);
    expect(sameModelChoice({ model: 'opus', effort: 'high' }, { model: 'opus', effort: null })).toBe(false);
    expect(sameModelChoice({ model: 'opus' }, { model: 'sonnet' })).toBe(false);
  });
});
