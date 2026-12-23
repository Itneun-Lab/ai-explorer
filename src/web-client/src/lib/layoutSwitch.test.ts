import { describe, it, expect } from 'vitest';
import { targetPaneFor } from './layoutSwitch';

describe('targetPaneFor', () => {
  it('leaves a pane that exists in the new layout alone', () => {
    expect(targetPaneFor('pane-top-left', 'four')).toBeNull();
    expect(targetPaneFor('pane-left', 'two')).toBeNull();
    expect(targetPaneFor('pane-only', 'single')).toBeNull();
  });

  it('folds every pane into the lone pane of single', () => {
    for (const p of ['pane-top-left', 'pane-top-right', 'pane-bottom-left', 'pane-bottom-right', 'pane-left', 'pane-right']) {
      expect(targetPaneFor(p, 'single')).toBe('pane-only');
    }
  });

  it('folds four into two by side, and the lone pane to the left', () => {
    expect(targetPaneFor('pane-top-left', 'two')).toBe('pane-left');
    expect(targetPaneFor('pane-bottom-left', 'two')).toBe('pane-left');
    expect(targetPaneFor('pane-top-right', 'two')).toBe('pane-right');
    expect(targetPaneFor('pane-bottom-right', 'two')).toBe('pane-right');
    expect(targetPaneFor('pane-only', 'two')).toBe('pane-left');
  });

  it('opens two and single out into the top panes of four', () => {
    expect(targetPaneFor('pane-left', 'four')).toBe('pane-top-left');
    expect(targetPaneFor('pane-right', 'four')).toBe('pane-top-right');
    expect(targetPaneFor('pane-only', 'four')).toBe('pane-top-left');
  });

  it('returns null for an unknown pane going to two or four', () => {
    expect(targetPaneFor('pane-nowhere', 'two')).toBeNull();
    expect(targetPaneFor('pane-nowhere', 'four')).toBeNull();
  });
});
