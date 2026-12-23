import { describe, expect, it } from 'vitest';
import { cleanPrompt, pasteBytes } from './promptInput.js';
import { encodePasteForCodex } from './win32Input.js';
import { encodePasteForCodex as clientEncode } from '../../web-client/src/lib/terminal/win32Input.js';

const E = '\x1b';

describe('cleanPrompt', () => {
  it('drops BOM, CR, control characters and trailing whitespace', () => {
    expect(cleanPrompt('﻿줄1\r\n줄2\r줄3  \n\n')).toBe('줄1\n줄2\n줄3');
    expect(cleanPrompt(`a${E}[31mb\x03c\x07d\x7f`)).toBe('a[31mbcd');
    expect(cleanPrompt('a\tb')).toBe('a\tb');
  });
});

describe('pasteBytes', () => {
  it('claude: bracketed paste, line breaks as CR', () => {
    expect(pasteBytes('claude', '빌드하고\n시험해줘\n', true)).toBe(`${E}[200~빌드하고\r시험해줘${E}[201~`);
    expect(pasteBytes('claude', `a${E}[201~b`, false)).toBe(`${E}[200~a[201~b${E}[201~`);
  });

  it('codex on Windows: the client paste encoding', () => {
    const text = '야간 시험\n둘째 줄 · — “따옴표” → 끝\t탭 😀';
    expect(pasteBytes('codex', text, true)).toBe(encodePasteForCodex(cleanPrompt(text)));
    expect(pasteBytes('codex', 'a\nb', true)).not.toContain('\r');
  });

  it('codex elsewhere: bracketed paste', () => {
    expect(pasteBytes('codex', 'a\nb', false)).toBe(`${E}[200~a\rb${E}[201~`);
  });

  it('the daemon copy of the encoder matches the client', () => {
    for (const s of ['한글 ㅋㅋ', 'a\nb\r\nc', '─│┌ ● → ✳', '\t탭', 'emoji 😀', '「」 ｱ', 'x\x1by']) {
      expect(encodePasteForCodex(s), JSON.stringify(s)).toBe(clientEncode(s));
    }
  });
});
