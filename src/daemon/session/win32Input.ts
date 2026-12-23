/* Same content as src/web-client/src/lib/terminal/win32Input.ts (the client's
 * paste encoding): tab schedules type into codex exactly as a person's paste
 * would. promptInput.test.ts checks the two give the same bytes. */
/**
 * ConPTY win32-input-mode key encoding (`ESC [ Vk;Sc;Uc;Kd;Cs;Rc _`).
 *
 * Why this exists: full-screen Windows CLIs like codex read *console key
 * events* (ReadConsoleInput), not a byte stream. A raw control byte written
 * to ConPTY's input pipe — e.g. 0x0A for Ctrl+J — is NOT reconstructed into
 * a "J pressed with Ctrl held" event, so codex's Ctrl+J (insert newline)
 * simply never fires from a plain-byte terminal. Real Windows terminals
 * solve this with win32-input-mode: the key event is encoded as this escape
 * sequence and ConPTY synthesizes the exact INPUT_RECORD.
 *
 * Verified against codex v0.147.0 in the sandbox: raw 0x0A → ignored;
 * WIN32_CTRL_J / WIN32_SHIFT_ENTER → newline inserted in the composer.
 * Byte-stream readers (claude/node, cmd.exe) are unaffected — ConPTY cooks
 * the synthesized event back to the same bytes they receive today.
 *
 * Format reference: Windows Terminal's win32-input-mode spec
 * (Vk=virtual key, Sc=scan code, Uc=char code, Kd=keydown flag,
 *  Cs=control-key-state bitmask, Rc=repeat count).
 */

/** wincon.h LEFT_CTRL_PRESSED */
export const CTRL_PRESSED = 0x0008;
/** wincon.h SHIFT_PRESSED */
export const SHIFT_PRESSED = 0x0010;

export interface Win32Key {
  /** Virtual-key code (e.g. 74 = 'J', 13 = VK_RETURN). */
  vk: number;
  /** Keyboard scan code (e.g. 36 = J, 28 = Enter). */
  scanCode: number;
  /** Character the keystroke produces (e.g. 10 for Ctrl+J). */
  ch: number;
  /** CONTROL_KEY_STATE bitmask. */
  modifiers: number;
}

const ESC = String.fromCharCode(27); // ESC kept out of source text so tooling never mangles a raw control byte

/** Keydown + keyup pair — both are needed so the synthesized key state is
 *  balanced (a lone keydown can leave the console thinking the key is held). */
export function win32KeySequence(k: Win32Key): string {
  const ev = (down: 0 | 1): string => `${ESC}[${k.vk};${k.scanCode};${k.ch};${down};${k.modifiers};1_`;
  return ev(1) + ev(0);
}

/** Ctrl+J — codex TUI "insert newline". */
export const WIN32_CTRL_J = win32KeySequence({ vk: 74, scanCode: 36, ch: 10, modifiers: CTRL_PRESSED });

/** Shift+Enter — codex TUI "insert newline" (the binding users expect first). */
export const WIN32_SHIFT_ENTER = win32KeySequence({ vk: 13, scanCode: 28, ch: 13, modifiers: SHIFT_PRESSED });

/** Escape. A bare 0x1b byte is ambiguous to ConPTY's input parser ("is a
 *  sequence about to follow?") and gets swallowed for console-event readers
 *  — Esc simply never reached codex. Encoding the real key removes the
 *  ambiguity; byte readers still receive a clean 0x1b, cooked by ConPTY. */
export const WIN32_ESCAPE = win32KeySequence({ vk: 27, scanCode: 1, ch: 27, modifiers: 0 });

/** One UTF-16 unit as a key event with no virtual key — how Windows Terminal
 *  delivers a character no key on the layout produces. */
export function win32Char(unit: number): string {
  return win32KeySequence({ vk: 0, scanCode: 0, ch: unit, modifiers: 0 });
}

/**
 * Characters ConPTY hands to codex intact as plain text (measured with codex
 * 0.172.0 on Korean Windows). They must STAY plain: Hangul sent as key events
 * arrives split into jamo, and emoji (surrogate pairs) are dropped.
 */
function plainIsSafe(c: number): boolean {
  return (c >= 0x20 && c < 0x7f)
    || (c >= 0x1100 && c <= 0x11ff) // Hangul jamo
    || (c >= 0x3000 && c <= 0x30ff) // CJK punctuation 「」, hiragana, katakana
    || (c >= 0x3130 && c <= 0x318f) // Hangul compatibility jamo (ㅋㅋ)
    || (c >= 0x3400 && c <= 0x4dbf) // CJK ext A
    || (c >= 0x4e00 && c <= 0x9fff) // CJK ideographs
    || (c >= 0xa960 && c <= 0xa97f) // Hangul jamo ext A
    || (c >= 0xac00 && c <= 0xd7ff) // Hangul syllables + jamo ext B
    || (c >= 0xd800 && c <= 0xdfff) // surrogates (emoji etc.)
    || (c >= 0xf900 && c <= 0xfaff) // CJK compatibility ideographs
    || (c >= 0xff00 && c <= 0xffef); // full-width forms
}

/**
 * A clipboard paste for a codex tab on Windows.
 *
 * codex reads console key events, and on Windows it gets no bracketed paste
 * through ConPTY: it guesses "this is a paste" from how fast keys arrive. A
 * line break written as CR becomes an Enter key, so whenever that guess fails
 * (seen with long pastes in resumed sessions, and with any short paste) the
 * first lines are SUBMITTED and the rest queued as further messages. And
 * symbols with no key on the layout (box drawing ─│┌, ●, →, …) vanish as plain
 * text — the tables the CLIs print, copied back in, lost their borders.
 *
 * So nothing here depends on the guess: each line break is Ctrl+J (codex's
 * insert-newline, never a submit), those symbols go as key events, tabs as
 * spaces (Tab queues the message while codex is working) and other control
 * characters are dropped (an ESC would interrupt the turn).
 */
export function encodePasteForCodex(text: string): string {
  const s = text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ');
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x0a) out += WIN32_CTRL_J;
    else if (c < 0x20 || c === 0x7f) continue;
    else if (plainIsSafe(c)) out += s[i];
    else out += win32Char(c);
  }
  return out;
}
