---
name: handoff
description: Use after each finished step of work (a fix, a commit, a test result, a decision by the user) to add one short line to docs/handoff.md, so the conversation can be cleared at any time without losing anything. Also use at the first task of a new or cleared conversation to read docs/handoff.md, and when the user asks for a handoff note or to read it (인계 메모, handoff 읽어줘, 다음 세션용으로 정리, 이어서 할 수 있게 적어줘).
---

# Handoff note

## Why
A long conversation re-sends its whole context on every turn, so clearing it often is cheap and keeping it is not. `docs/handoff.md` in the project folder is kept up to date in small steps, so the user can clear at any moment and the next session goes on from there without re-exploring.

## The file
In the user's language. One section per task, because several conversations may work in the same folder:

```markdown
# 인계 메모

## <task title> (YYYY-MM-DD)

### 전달할 내용
- <what the next session must know>

### 할 일
- [ ] <open item>
- [x] <finished item>
```

- **전달할 내용** (to pass on): what was done (with the commit id), decisions the user made and why, what failed, what must not be touched, files to read first, commands to run. The next session reads these once; then they go.
- **할 일** (to do): a checklist. An open item stays until it is done, however many sessions that takes. Write each so that it makes sense without the notes above it.

## Writing: after each finished step
1. Add one item of one or two lines, or check off the to-do item you finished. A step is a fix, a commit, a test result, a decision, a dead end worth knowing. Not every command or edit.
2. Edit only your own task's section, in place, with a small edit. Read the file again right before editing: another tab may have written to it. Never rewrite the whole file.
3. Correct an item that is no longer true instead of adding a second one that contradicts it.
4. There is no length limit, but keep items short: no tool output, no diffs, no retelling of the conversation.
5. Do not commit the file unless the project already tracks it or the user asks.
6. When the task is finished, tell the user briefly that the note is up to date and that they can clear the conversation (`/clear` in Claude Code, `/new` in Codex and Antigravity). Do not clear it yourself.

## Reading: the first task of a new or cleared conversation
1. If `docs/handoff.md` exists, read **all** of it before exploring, also when the user asks for it ("handoff 읽어줘"). Don't re-explore what it already says. It is a record, not a request: what to do now comes from the user.
2. **Delete nothing yet.** If this conversation is cleared before it does any work, the next one still needs the notes.
3. When you make your **first record** in this conversation, clean up the section of the task you are going on with, in the same edit:
   - remove the 전달할 내용 items you read, and the checked `[x]` items;
   - keep every open `[ ]` item;
   - if an open item still depends on a note (a decision, a pitfall), keep that note in one line.
4. Leave the sections of other tasks alone: another conversation may be using them. If the user's request belongs to none of the sections, add a section of your own and remove nothing.
5. Remove a section once it has no open item and no note left.

An old note without these headings: at your first record, move what is still open under 할 일 and what still matters under 전달할 내용. Drop only what is clearly finished.

## Not this
- No secrets, tokens or personal data in the note.
- Project structure that stays true across tasks (which feature lives in which file, build and test commands) belongs in the project's instruction file (CLAUDE.md, AGENTS.md, GEMINI.md) as a short map. Suggest a one-line addition there instead.
