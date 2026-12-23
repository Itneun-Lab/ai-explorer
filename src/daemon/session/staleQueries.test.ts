import { describe, expect, it } from 'vitest';
import { QUERY_FRESH_MS, replayOutput, stripTerminalQueries } from './staleQueries.js';

// What the CLIs ask as they start (from tab logs; the fake CLIs ask the same).
const CODEX = '\x1b[?2004$p\x1b[?9001$p\x1b]10;?\x1b\\\x1b]11;?\x1b\\\x1b[?u\x1b[6n';
const CLAUDE = '\x1b[c\x1b[>q\x1b[?u';
const AGY = '\x1b[?2026$p\x1b[?2027$p\x1b]11;?\x1b\\\x1b[?u';

describe('stripTerminalQueries', () => {
  it('takes out every question the CLIs ask and leaves what they draw', () => {
    expect(stripTerminalQueries(`a${CODEX}b${CLAUDE}c${AGY}d`)).toBe('abcd');
    expect(stripTerminalQueries('\x1b[0c\x1b[>0c\x1b[5n\x1b[?6n\x1b[>0q\x1b]4;1;?\x07\x1b]12;?\x07\x1bP$qm\x1b\\')).toBe('');
  });

  it('keeps drawing, modes, titles, colours being set and cursor moves', () => {
    const draw = '\x1b[?2026h\x1b[?25l[codex] 한글 🙂\x1b[2m x\x1b[0m\r\n\x1b[12;40H\x1b[?2004h\x1b]0;title\x07\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\\x1b[5C\x1b[?1u\x1b[>1u\x1b[6;3R';
    expect(stripTerminalQueries(draw)).toBe(draw);
  });
});

describe('replayOutput', () => {
  it('keeps the questions of output just printed: the CLI may still be waiting', () => {
    expect(replayOutput(CODEX, 10_000, 10_000 + QUERY_FRESH_MS)).toBe(CODEX);
  });

  it('drops the questions of older output (a screen that attached late)', () => {
    expect(replayOutput(`x${CODEX}`, 10_000, 10_000 + QUERY_FRESH_MS + 1)).toBe('x');
  });
});
