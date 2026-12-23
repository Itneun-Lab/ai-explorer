import { describe, expect, it } from 'vitest';
import {
  win32KeySequence, WIN32_CTRL_J, WIN32_SHIFT_ENTER, WIN32_ESCAPE, CTRL_PRESSED, SHIFT_PRESSED,
  win32Char, encodePasteForCodex,
} from './win32Input';

const ESC = String.fromCharCode(27);

describe('win32KeySequence', () => {
  it('emits a keydown+keyup pair in ConPTY win32-input-mode format', () => {
    const seq = win32KeySequence({ vk: 74, scanCode: 36, ch: 10, modifiers: CTRL_PRESSED });
    expect(seq).toBe(`${ESC}[74;36;10;1;8;1_${ESC}[74;36;10;0;8;1_`);
  });

  it('WIN32_CTRL_J encodes Ctrl+J (VK 74, LF char, ctrl modifier)', () => {
    expect(WIN32_CTRL_J).toBe(`${ESC}[74;36;10;1;8;1_${ESC}[74;36;10;0;8;1_`);
  });

  it('WIN32_SHIFT_ENTER encodes Shift+Enter (VK 13, CR char, shift modifier)', () => {
    expect(WIN32_SHIFT_ENTER).toBe(`${ESC}[13;28;13;1;16;1_${ESC}[13;28;13;0;16;1_`);
  });

  it('WIN32_ESCAPE encodes a bare Escape key (VK 27, no modifiers)', () => {
    expect(WIN32_ESCAPE).toBe(`${ESC}[27;1;27;1;0;1_${ESC}[27;1;27;0;0;1_`);
  });

  it('modifier constants match wincon.h control-key-state flags', () => {
    expect(CTRL_PRESSED).toBe(0x0008);
    expect(SHIFT_PRESSED).toBe(0x0010);
  });
});

describe('encodePasteForCodex', () => {
  it('never sends CR — a CR reaches codex as Enter and submits mid-paste', () => {
    for (const nl of ['\r\n', '\n', '\r']) {
      const out = encodePasteForCodex(`첫 줄${nl}둘째 줄${nl}셋째`);
      expect(out).not.toContain('\r');
      expect(out).toBe(`첫 줄${WIN32_CTRL_J}둘째 줄${WIN32_CTRL_J}셋째`);
    }
  });

  it('turns CRLF into ONE newline (it used to become two)', () => {
    expect(encodePasteForCodex('a\r\n\r\nb')).toBe(`a${WIN32_CTRL_J}${WIN32_CTRL_J}b`);
  });

  it('keeps text ConPTY already delivers intact as plain text', () => {
    const plain = 'abc 123 ~!@# 한글 ㅋㅋ 漢字 かな 「」 （） 😀';
    expect(encodePasteForCodex(plain)).toBe(plain);
  });

  it('sends symbols that vanish as plain text as key events', () => {
    expect(encodePasteForCodex('│a●')).toBe(`${win32Char(0x2502)}a${win32Char(0x25cf)}`);
    for (const c of '─┌┐└┘├┤┬┴┼★※→…·—°±ñé') {
      expect(encodePasteForCodex(c)).toBe(win32Char(c.charCodeAt(0)));
    }
  });

  it('replaces tabs with spaces — a Tab key queues the message while codex works', () => {
    expect(encodePasteForCodex('a\tb')).toBe('a    b');
  });

  it('drops other control characters (an ESC would interrupt codex)', () => {
    expect(encodePasteForCodex(`a${ESC}b\x03c\x7fd`)).toBe('abcd');
  });

  it('win32Char is a vk-0 keydown+keyup carrying the character', () => {
    expect(win32Char(0x2502)).toBe(`${ESC}[0;0;9474;1;0;1_${ESC}[0;0;9474;0;0;1_`);
  });
});
