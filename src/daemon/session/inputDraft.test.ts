import { describe, expect, it } from 'vitest';
import { composerAfter, isInterruptKey, isTerminalReply, UNKNOWN, userKeys } from './inputDraft.js';

const E = '\x1b';
const w32 = (vk: number, uc: number, kd: 0 | 1, cs = 0, rc = 1) => `${E}[${vk};0;${uc};${kd};${cs};${rc}_`;
/** Draft or not, from an empty composer (or a given count). */
const draft = (data: string, prev = 0): boolean => composerAfter(prev, data) > 0;
const BS = '\x7f';

describe('composerAfter', () => {
  it('typed characters make a draft; Enter and Ctrl+C clear it', () => {
    expect(draft('a')).toBe(true);
    expect(draft('한')).toBe(true);
    expect(draft('\r', UNKNOWN)).toBe(false);
    expect(draft('abc\r')).toBe(false);
    expect(draft('a\rb')).toBe(true);
    expect(draft('\x03', UNKNOWN)).toBe(false);
  });

  // 2026-12-08: text typed and then erased with Backspace kept "a draft"
  // until the next Enter, and the evening schedule waited on an empty composer.
  it('Backspace takes back what was typed', () => {
    expect(composerAfter(0, 'abc')).toBe(3);
    expect(draft(BS.repeat(3), 3)).toBe(false);
    expect(draft(BS.repeat(2), 3)).toBe(true);
    expect(draft('abc' + BS.repeat(5))).toBe(false);
    expect(draft('한글' + BS + BS)).toBe(false);
    expect(draft('\b', 1)).toBe(false); // Ctrl+H
    // Spaces are text too: "a b" needs three.
    expect(draft('a b' + BS + BS)).toBe(true);
    expect(draft('a b' + BS.repeat(3))).toBe(false);
    // A newline (Ctrl+J, as the app sends Shift+Enter) is one more.
    expect(draft('a\nb' + BS + BS)).toBe(true);
    expect(draft('a\nb' + BS.repeat(3))).toBe(false);
    expect(draft(BS)).toBe(false);
  });

  it('what it cannot count stays a draft until Enter or Ctrl+C', () => {
    expect(draft(`${E}[A`)).toBe(true); // ↑ recalls an entry
    expect(draft(`${E}[B`)).toBe(true);
    expect(draft(`${E}OA`)).toBe(true);
    expect(draft(`${E}[1;5A`)).toBe(true);
    expect(draft('\t')).toBe(true); // completion
    expect(draft(`${E}[200~a${E}[201~`)).toBe(true);
    expect(draft(`${E}[200~a${E}[201~` + BS.repeat(9))).toBe(true);
    expect(draft(`${E}[200~  \n ${E}[201~`)).toBe(true);
    expect(draft('\x19')).toBe(true); // Ctrl+Y puts killed text back
    expect(draft('\x1f')).toBe(true); // Ctrl+_ undo
    expect(draft('\x16')).toBe(true); // Ctrl+V (an image)
    expect(draft(`${E}[A` + BS.repeat(50) + '\r')).toBe(false);
    expect(composerAfter(UNKNOWN, 'a' + BS)).toBe(UNKNOWN);
  });

  // 2026-12-11: a Tab pressed while claude worked held the evening schedule
  // all night ("쓰다 만 글"); the composer stayed empty (cursor at its start
  // until 22:03). While the CLI works there is no suggestion for Tab to take.
  it('Tab while the CLI works fills nothing on an empty composer', () => {
    const working = { working: true };
    expect(composerAfter(0, '\t', working)).toBe(0);
    expect(composerAfter(0, w32(9, 9, 1) + w32(9, 9, 0), working)).toBe(0);
    // With text there, the count can't be trusted any more (completion).
    expect(composerAfter(2, '\t', working)).toBe(UNKNOWN);
    // Not working: a suggestion may be on screen for Tab to take.
    expect(composerAfter(0, '\t')).toBe(UNKNOWN);
    // Other fill keys still fill while working (↑ recalls an entry).
    expect(composerAfter(0, `${E}[A`, working)).toBe(UNKNOWN);
  });

  it('once the cursor may have moved, Backspace no longer counts', () => {
    expect(draft(`abc${E}[D` + BS.repeat(3))).toBe(true);
    expect(draft(`abc${E}[H` + BS.repeat(3))).toBe(true);
    expect(draft(`abc${E}[1~` + BS.repeat(3))).toBe(true);
    expect(draft('abc\x01' + BS.repeat(3))).toBe(true); // Ctrl+A
    expect(draft('abc\x17' + BS.repeat(3))).toBe(true); // Ctrl+W
    expect(draft(`abc${E}[3~` + BS.repeat(3))).toBe(true); // Delete
    expect(draft(`abc${E}` + BS.repeat(3))).toBe(true); // Esc
    expect(draft(`abc${E}[<0;10;5M` + BS.repeat(3))).toBe(true); // a click
    // On an empty composer they move nothing.
    expect(draft(`${E}[D${E}[C${E}[H`)).toBe(false);
    expect(draft('\x01\x0f\x14\x0c')).toBe(false); // Ctrl+A/O/T/L
    expect(draft(E)).toBe(false);
    expect(draft(`${E}[<0;10;5M${E}[<0;10;5m`)).toBe(false);
  });

  it('focus, mouse moves and wheel are not edits', () => {
    expect(draft(`abc${E}[I${E}[O` + BS.repeat(3))).toBe(false);
    expect(draft(`abc${E}[<35;10;5M${E}[<64;10;5M${E}[<65;10;5M` + BS.repeat(3))).toBe(false);
    expect(draft(`abc${E}[<0;10;5m` + BS.repeat(3))).toBe(false); // a release
  });

  it('win32 key events', () => {
    expect(draft(w32(65, 97, 1))).toBe(true);
    expect(draft(w32(65, 97, 0))).toBe(false);
    expect(composerAfter(0, w32(65, 97, 1, 0, 3))).toBe(3); // repeat count
    expect(draft(w32(13, 13, 1) + w32(13, 13, 0), UNKNOWN)).toBe(false);
    expect(composerAfter(2, w32(13, 13, 1, 0x0010))).toBe(3); // Shift+Enter: a newline
    expect(composerAfter(0, w32(74, 10, 1, 0x0008))).toBe(1); // Ctrl+J
    expect(draft(w32(67, 3, 1, 0x0008), UNKNOWN)).toBe(false); // Ctrl+C
    expect(draft(w32(38, 0, 1))).toBe(true); // ↑
    expect(draft(w32(9, 9, 1))).toBe(true); // Tab
    expect(draft(w32(16, 0, 1, 0x0010))).toBe(false); // Shift alone
    expect(draft(w32(0, 0x2192, 1))).toBe(true); // → as a char event
    expect(draft(w32(8, 127, 1), 1)).toBe(false); // Backspace
    expect(composerAfter(5, w32(8, 127, 1, 0, 2))).toBe(3);
    expect(draft(w32(8, 127, 1, 0x0008), 1)).toBe(true); // Ctrl+Backspace: a word
    expect(draft(w32(37, 0, 1), 1)).toBe(true); // ←
    expect(draft(w32(37, 0, 1))).toBe(false);
    expect(draft(w32(66, 98, 1, 0x0002))).toBe(true); // Alt+b: not counted
  });

  it('terminal strings are not typing', () => {
    expect(draft(`${E}P>|xterm.js(5.5.0)${E}\\`)).toBe(false);
    expect(draft(`${E}]11;rgb:0000/0000/0000${E}\\`)).toBe(false);
    expect(draft(`${E}[?1;2c`)).toBe(false);
  });
});

describe('isTerminalReply / userKeys', () => {
  it('recognises xterm answers', () => {
    for (const r of [
      `${E}[?1;2c`, `${E}[>0;276;0c`, `${E}[12;40R`, `${E}[?2004;1$y`, `${E}[2;1$y`,
      `${E}]10;rgb:ffff/ffff/ffff${E}\\`, `${E}]11;rgb:0000/0000/0000\x07`, `${E}]4;1;rgb:cd/00/00\x07`,
      `${E}P>|xterm.js(5.5.0)${E}\\`, `${E}P1$r0m${E}\\`, `${E}[8;30;120t`, `${E}[?0u`,
      `${E}[?1;2c${E}[12;40R`,
    ]) expect(isTerminalReply(r), JSON.stringify(r)).toBe(true);
  });

  it('typing, arrows and pastes are not replies', () => {
    for (const k of ['a', `${E}[A`, `${E}[200~x${E}[201~`, '\r', w32(65, 97, 1), '', `${E}[?1;2ca`]) {
      expect(isTerminalReply(k), JSON.stringify(k)).toBe(false);
    }
  });

  it('userKeys drops replies, focus and mouse; keeps the rest', () => {
    expect(userKeys(`${E}[?1;2c`)).toBe('');
    expect(userKeys(`${E}[I`)).toBe('');
    expect(userKeys(`${E}[O`)).toBe('');
    expect(userKeys(`${E}[<0;10;5M${E}[<0;10;5m`)).toBe('');
    expect(userKeys(`${E}[M !!`)).toBe('');
    expect(userKeys(`${E}[I` + 'a')).toBe('a');
    expect(userKeys(`${E}[A`)).toBe(`${E}[A`);
    expect(userKeys(w32(65, 97, 1))).toBe(w32(65, 97, 1));
  });
});

describe('isInterruptKey', () => {
  it('Esc and Ctrl+C, as bytes or win32-input-mode key-downs', () => {
    expect(isInterruptKey('\x1b')).toBe(true);
    expect(isInterruptKey('\x03')).toBe(true);
    expect(isInterruptKey('\x1b[27;1;27;1;0;1_\x1b[27;1;27;0;0;1_')).toBe(true);
    expect(isInterruptKey('\x1b[67;46;3;1;8;1_')).toBe(true);
  });
  it('not other keys, sequences or terminal replies', () => {
    expect(isInterruptKey('a')).toBe(false);
    expect(isInterruptKey('\x1b[A')).toBe(false);
    expect(isInterruptKey('\x1b[27;1;27;0;0;1_')).toBe(false); // key-up only
    expect(isInterruptKey('\x1b[I')).toBe(false);
    expect(isInterruptKey('')).toBe(false);
  });
});
