import { describe, expect, it, vi } from 'vitest';
import { planConversation } from './conversationPlan.js';
import type { ConversationDeps } from './sessionTypes.js';

const U = '11111111-2222-3333-4444-555555555555';
const FRESH = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function deps(over: Partial<ConversationDeps> = {}): ConversationDeps {
  return { claudeCanName: () => true, claudeRecord: () => 'present', newId: () => FRESH, ...over };
}
const plan = (
  req: { tool: 'claude' | 'codex' | 'shell'; resume?: boolean; conversationId?: string | null },
  conv: ConversationDeps | undefined,
  extra = '',
  command: string = req.tool,
) => planConversation(req, command, 'C:\\work', extra, conv);

describe('planConversation', () => {
  it('starts as before without conversation deps', () => {
    expect(plan({ tool: 'claude', resume: true, conversationId: U }, undefined))
      .toEqual({ start: null, resume: true, id: null });
  });

  it('starts as before for a shell tab or a command that is not the tool itself', () => {
    expect(plan({ tool: 'shell' }, deps()).start).toBeNull();
    expect(plan({ tool: 'claude' }, deps(), '', 'claude-wrapper').start).toBeNull();
  });

  it('names a new claude tab by --session-id when claude takes ids', () => {
    expect(plan({ tool: 'claude' }, deps()))
      .toEqual({ start: { id: FRESH, mode: 'new', named: true }, resume: false, id: FRESH });
  });

  it('leaves a new claude tab alone when claude cannot take ids', () => {
    expect(plan({ tool: 'claude' }, deps({ claudeCanName: () => false })))
      .toEqual({ start: null, resume: undefined, id: null });
  });

  it('leaves the conversation to claude flags that choose their own', () => {
    expect(plan({ tool: 'claude', conversationId: U, resume: true }, deps(), '--resume x').start).toBeNull();
  });

  it('resumes a claude conversation that has a record', () => {
    expect(plan({ tool: 'claude', resume: true, conversationId: U }, deps()))
      .toEqual({ start: { id: U, mode: 'resume', named: true }, resume: true, id: U });
  });

  it('restarts an id claude never recorded as new (named), or fresh (cannot name)', () => {
    const absent = (named: boolean): ConversationDeps => deps({ claudeRecord: () => 'absent', claudeCanName: () => named });
    expect(plan({ tool: 'claude', resume: true, conversationId: U }, absent(true)))
      .toEqual({ start: { id: U, mode: 'new', named: true }, resume: false, id: U });
    expect(plan({ tool: 'claude', resume: true, conversationId: U }, absent(false)))
      .toEqual({ start: null, resume: false, id: null });
  });

  it('keeps the folder-newest resume when no id is known', () => {
    expect(plan({ tool: 'claude', resume: true }, deps()))
      .toEqual({ start: null, resume: true, id: null });
  });

  it('ignores an id that is not a conversation id', () => {
    expect(plan({ tool: 'codex', resume: true, conversationId: 'not-an-id' }, deps()).start).toBeNull();
  });

  it('resumes a codex conversation by id and does not invent one for a new tab', () => {
    expect(plan({ tool: 'codex', resume: true, conversationId: U }, deps()))
      .toEqual({ start: { id: U, mode: 'resume', named: false }, resume: true, id: U });
    expect(plan({ tool: 'codex' }, deps()).id).toBeNull();
  });

  it('falls back to the old start when the record lookup throws', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const throwing = deps({ claudeRecord: () => { throw new Error('boom'); } });
    expect(plan({ tool: 'claude', resume: true, conversationId: U }, throwing))
      .toEqual({ start: null, resume: true, id: null });
    err.mockRestore();
  });
});
