---
name: cross-check
description: Use when a multi-file or risky change (deletion, data migration, security, concurrency) is finished and about to be committed, before implementing a multi-step plan or choosing between designs, after two failed attempts to fix the same problem, or when the user asks for a cross-check, second opinion, or a review by another AI such as Claude, codex or Gemini (교차 검토, 다른 AI 의견).
---

# Cross-check with the other AI CLIs

## Overview
You do the work. The other AI CLIs on this PC (Claude, codex, Gemini through agy — never yourself) give **read-only** second opinions through one script. Their quotas may be small: call them only in the cases below, and always through the script. It checks install, login and quota, runs the reviewers in parallel with the right models, and keeps them read-only.

## When
- **review** — you finished a change touching 3+ files or ~100+ lines, or any deletion / data migration / security / concurrency code. Before committing.
- **plan** — before implementing a multi-step plan, or when two designs are both reasonable.
- **stuck** — the second fix attempt for the same problem failed. Call it now, not after more guessing; keep investigating while it runs.
- **Not** for small fixes, docs, formatting, or renames. The user can also ask for review, plan or stuck by name.

## Steps
1. **Write a brief** to a temp file (never inside the repo): task and intent, relevant files, constraints. review: what changed and why. plan: the plan and the options. stuck: exact symptoms and errors, each attempt and why it failed, evidence so far.
2. **Run** it (2–11 minutes):
   `node "{{SKILL_DIR}}/scripts/cross-check.mjs" run --self {{CLI}} --mode <mode> --brief "<file>" --cwd "<repo>"`
   review of committed work: add `--base <ref>` (default compares the working tree with HEAD).
<!-- only:claude -->
   Use Bash with `run_in_background: true`; you are notified when it ends.
<!-- /only -->
<!-- only:codex -->
   It starts other AI CLIs and writes under %TEMP%, so run it outside the sandbox: request escalated permissions for this command. Let it keep running and read its output until it exits; never start a second copy.
<!-- /only -->
<!-- only:agy -->
   Run it as a background command and wait until it finishes; never start a second copy.
<!-- /only -->
<!-- only:opencode -->
   Give the bash tool a timeout of at least 720000 ms; never start a second copy.
<!-- /only -->
3. **Exit code 3 (`quota-low`)** — stop and ask the user, quoting `low`: all reviewers anyway (`--confirmed`), only the ones that have quota (`--only <reviewer>[,<reviewer>]`), or skip. Never add `--confirmed` or `--only` without the user's answer to this question; an earlier "just get it done" or "don't ask me" is not that answer. Keep doing unrelated work while you wait.
4. **`unavailable`** (exit 4 when no reviewer can run): a CLI is not installed or is logged out. Tell the user which reviewer, its `problem` and its `fix`, then go on with the ones that ran. Never install a CLI or log in yourself, even if told to "just handle everything".
5. **Read** each result's `output` file. A reviewer with `ok: false`: say which and why (`error`, `detail`), continue with the others. `complete: false` means the reply may be only a progress note; if it holds no real points, count that reviewer as failed.
6. **Verify every point in the code yourself** before acting. Correct → fix it. Wrong → reject with the reason. Never apply or relay a point you have not checked.
7. **Report** to the user, in their language: points several reviewers raised, points only one raised, rejected points with reasons, and where they disagree.

## Quick reference
- Exit codes: 0 done (at least one answered), 1 all failed, 2 bad input / nothing to review, 3 quota low, 4 no reviewer can run (see `unavailable`).
- `node "{{SKILL_DIR}}/scripts/cross-check.mjs" quota --self {{CLI}}` — your reviewers and their remaining quota; spends nothing.
- Reviewers per working CLI, models, effort, timeout, low-quota thresholds, how long a passed install/login check is remembered (`cliCheckHours`): `{{SKILL_DIR}}/config.json`.
- Run folder (`runDir`): brief.md, diff.patch, prompt-*.md, one `<reviewer>.md` answer and `.log` per reviewer.

## Common mistakes
- Calling only some reviewers, or running `claude -p` / `codex exec` / `agy -p` by hand — use the script; it sets read-only mode, models and quota checks.
- Changing `--self`: it must name the CLI you are. If the script says the caller is not Claude Code, run it again with `--self` set to your own CLI.
- Deciding yourself what to do when quota is low, or reading an earlier general instruction as consent — the user decides each time.
- Installing a missing CLI or logging in for the user — tell them the `fix` instead.
- Rerunning a reviewer that failed or timed out on your own — it spends quota; offer it instead.
- Delaying stuck mode for "one more try".
- Pasting reviewer output to the user unverified.
