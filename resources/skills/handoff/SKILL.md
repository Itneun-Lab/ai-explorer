---
name: handoff
description: Use when one task (a feature, a bug) is finished or the user is about to end, clear or leave this conversation, and the next session should pick up without re-exploring - or when the user asks for a handoff note (인계 메모, 다음 세션용으로 정리, 이어서 할 수 있게 적어줘). Writes docs/handoff.md once, at the end. Also use at the start of a fresh session to read an existing docs/handoff.md before exploring.
---

# Handoff note

## Why
A long conversation re-sends its whole context on every turn. When one task is done, a fresh session that starts from a short note is far cheaper than continuing, and cheaper than re-exploring the code. The note replaces that exploration; it is not a progress log.

## Writing (end of a task, once)
1. Write `docs/handoff.md` in the project folder (create `docs/` if missing). **At most 10 lines**, in the user's language:
   - line 1: what task this note is about, and the date
   - current state: what is done, committed or not (commit id if any)
   - what is left, in order
   - pitfalls: what failed, what must not be touched, decisions the user made
   - where to start: the 2–5 files to read first, and the build/test commands to run
2. Replace the old note; don't append. If the file holds a note for a **different** unfinished task (another conversation in this folder), keep that one under it and say so in line 1.
3. Do not edit the note step by step during the work. Writing it once at the end is enough; rewriting it every step costs more than it saves.
4. Do not commit it unless the project already tracks `docs/handoff.md` or the user asks.
5. Then tell the user, briefly, that the note is written and suggest clearing the conversation or opening a new tab (`/clear` in Claude Code, `/new` in Codex and Antigravity). Do not clear it yourself.

## Reading (start of a fresh session)
If `docs/handoff.md` exists and the user's request continues that work, read it first and start from the files it names. Don't re-explore what it already says. If it is about another task, ignore it.

## Not this
- No running summary of the whole conversation, no tool output, no long diffs.
- No secrets, tokens or personal data in the note.
- Project structure that stays true across tasks (which feature lives in which file, build and test commands) belongs in the project's instruction file (CLAUDE.md, AGENTS.md, GEMINI.md) as a short map, not in the note. Suggest a one-line addition there instead.
