import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PANE_ASSIGNMENTS, SUPPORTED_TOOLS, defaultPaneAssignments, isHiddenTool, isRetiredTool, offeredTools,
  setRetiredTools,
} from './constants';

afterEach(() => { setRetiredTools([]); });

describe('hidden CLIs (OpenCode)', () => {
  it('are left out of the pickers', () => {
    expect(isHiddenTool('opencode')).toBe(true);
    expect(isHiddenTool('claude')).toBe(false);
    expect(offeredTools(SUPPORTED_TOOLS)).toEqual(['claude', 'codex', 'agy', 'cursor', 'shell']);
  });

  it('stay offered where the user already chose one', () => {
    expect(offeredTools(SUPPORTED_TOOLS, 'opencode')).toContain('opencode');
    expect(offeredTools(SUPPORTED_TOOLS, 'claude')).not.toContain('opencode');
    expect(offeredTools(SUPPORTED_TOOLS, undefined)).not.toContain('opencode');
  });
});

describe('an AI-only install (retired cmd, Cursor, OpenCode)', () => {
  it('offers only the AI CLIs, with no exception for a chosen one', () => {
    setRetiredTools(['shell', 'cursor', 'opencode']);
    expect(offeredTools(SUPPORTED_TOOLS)).toEqual(['claude', 'codex', 'agy']);
    expect(offeredTools(SUPPORTED_TOOLS, 'shell')).toEqual(['claude', 'codex', 'agy']);
    expect(offeredTools(SUPPORTED_TOOLS, 'opencode')).toEqual(['claude', 'codex', 'agy']);
    expect(isHiddenTool('cursor')).toBe(true);
    expect(isRetiredTool('shell')).toBe(true);
  });

  it('has no cmd pane by default', () => {
    setRetiredTools(['shell', 'cursor', 'opencode']);
    expect(defaultPaneAssignments()).toEqual({
      'pane-top-left': 'codex', 'pane-top-right': 'claude', 'pane-bottom-left': 'agy',
    });
  });

  // 기존 사용자는 영향이 없어야 한다.
  it('an existing install keeps every default and tool', () => {
    expect(defaultPaneAssignments()).toEqual(DEFAULT_PANE_ASSIGNMENTS);
    expect(isRetiredTool('shell')).toBe(false);
    expect(isHiddenTool('shell')).toBe(false);
  });
});
