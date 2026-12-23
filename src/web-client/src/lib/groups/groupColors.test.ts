import { describe, expect, it } from 'vitest';
import { GROUP_COLORS, groupHex, isGroupColor, nextGroupColor } from './groupColors';

describe('groupColors', () => {
  it('picks the least-used colour, ties in palette order', () => {
    expect(nextGroupColor([])).toBe('green');
    expect(nextGroupColor([{ color: 'green' }])).toBe('blue');
    expect(nextGroupColor([{ color: 'green' }, { color: 'blue' }, { color: null }])).toBe('purple');
    const all = GROUP_COLORS.map((color) => ({ color }));
    expect(nextGroupColor([...all, { color: 'green' }])).toBe('blue');
  });
  it('ignores groups without a colour or with an unknown one', () => {
    expect(nextGroupColor([{ color: null }, {}, { color: 'teal' }])).toBe('green');
  });
  it('maps names to hues; none and unknown give null', () => {
    expect(isGroupColor('red')).toBe(true);
    expect(isGroupColor('teal')).toBe(false);
    expect(groupHex('blue')).toMatch(/^#[0-9a-f]{6}$/);
    expect(groupHex(null)).toBeNull();
    expect(groupHex(undefined)).toBeNull();
    expect(groupHex('teal')).toBeNull();
  });
});
