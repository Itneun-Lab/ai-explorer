/**
 * What the client's input to a tab says about the user, for tab schedules
 * (docs/superpowers/specs/2026-12-07-tab-schedule-design.md): did the user
 * press a key (not the terminal answering the CLI's queries, not focus or the
 * mouse), and is unsent text probably sitting in the CLI's composer. The
 * daemon cannot see the composer, so the second is a guess from keys. It may
 * be wrong only towards "there is a draft", which delays a scheduled prompt;
 * the other way would paste the prompt onto the user's text and submit both.
 *
 * The guess is a count of characters typed since the composer was last known
 * empty, which Backspace takes back (text typed and then erased used to read
 * as a draft until the next Enter, and held the evening schedule on an empty
 * composer, 2026-12-08). Whatever cannot be counted — a paste, a recalled
 * entry, a completion, an undo, or an edit after the cursor may have moved —
 * makes it UNKNOWN, which only Enter, Ctrl+C or work starting clears.
 *
 * Tab completes, or takes the suggestion an idle claude shows in an empty
 * composer — but while the CLI works there is none: a Tab then fills an empty
 * composer with nothing (one held the evening schedule all night, 2026-12-11).
 *
 * A draft that sits untouched for 유휴 탭 자동 종료's minutes no longer holds a
 * schedule: it restarts the CLI on the same conversation, which empties the
 * composer (runStep.staleDraft, 2026-12-12) — still never pasting on top.
 */

/** Unsent text of a size the keys don't tell. */
export const UNKNOWN = Number.POSITIVE_INFINITY;

/* eslint-disable no-control-regex */
/** The terminal (xterm.js) answering the CLI: device attributes, cursor
 *  position, mode reports, colour queries, window size, keyboard flags,
 *  DCS replies (version, DECRQSS). */
const REPLY = new RegExp([
  /\x1b\[[?>=]?[\d;]*c/.source,
  /\x1b\[\d+;\d+R/.source,
  /\x1b\[\??[\d;]*\$y/.source,
  /\x1b\](?:1[0-2]|4);[^\x07\x1b]*(?:\x07|\x1b\\)/.source,
  /\x1b\[\d+;\d+;\d+t/.source,
  /\x1b\[\?\d+u/.source,
  /\x1b[P_^X][\s\S]*?(?:\x1b\\|\x07)/.source,
].join('|'), 'g');
/** Focus in/out and mouse reports (SGR, X10, urxvt). */
const POINTER = /\x1b\[[IO]|\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[M[\s\S]{3}|\x1b\[\d+;\d+;\d+M/g;

/** One key (or paste, or report) at a time, in order. Every alternative ends
 *  in a catch-all, so nothing is skipped. */
const TOKEN = new RegExp([
  /\x1b\[200~([\s\S]*?)\x1b\[201~/.source, // 1: paste body
  /\x1b[P_^X][\s\S]*?(?:\x1b\\|\x07)/.source, // DCS, SOS, PM, APC
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.source, // OSC
  /\x1b\[(\d+);(\d+);(\d+);(\d+);(\d+);(\d+)_/.source, // 2-7: win32 Vk;Sc;Uc;Kd;Cs;Rc
  /\x1b\[<(\d+);\d+;\d+([Mm])/.source, // 8-9: SGR mouse
  /\x1b\[M([\s\S])[\s\S]{2}/.source, // 10: X10 mouse
  /\x1b\[([0-?]*)[ -/]*([@-~])/.source, // 11-12: other CSI
  /\x1bO([\s\S])/.source, // 13: SS3
  /\x1b([\s\S])/.source, // 14: Alt+key
  /\x1b/.source, // a lone Esc
  /[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S]/.source, // one character
].join('|'), 'g');
/* eslint-enable no-control-regex */

/** win32 control-key state bits. */
const ALT = 0x0001 | 0x0002;
const CTRL = 0x0004 | 0x0008;
const SHIFT = 0x0010;
const VK = { BACK: 8, TAB: 9, PGUP: 33, PGDN: 34, END: 35, HOME: 36, LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, DELETE: 46 };

/** Ctrl+G (editor), N/P (history), R (search), V (an image), X (editor
 *  prefix), Y (yank), Z / _ (undo): they can fill the composer even empty. */
const FILL_CTRL = new Set([0x07, 0x0e, 0x10, 0x12, 0x16, 0x18, 0x19, 0x1a, 0x1f]);

type Key =
  /** Submits or clears the composer. */
  | { k: 'empty' }
  /** Adds `n` characters at the cursor (the end, while counted). */
  | { k: 'add'; n: number }
  /** Backspace, `n` times. */
  | { k: 'back'; n: number }
  /** Moves the cursor or deletes an unknown amount: once there is text, the
   *  count can't be trusted; on an empty composer it changes nothing. */
  | { k: 'edit' }
  /** May put text there even when empty. */
  | { k: 'fill' }
  | { k: 'none' };

/** What the CLI is doing, as far as it changes what a key does. */
export interface KeyContext {
  /** The CLI is working on a prompt (no suggestion on screen for Tab). */
  working?: boolean;
}

const EMPTY: Key = { k: 'empty' };
const EDIT: Key = { k: 'edit' };
const FILL: Key = { k: 'fill' };
const NONE: Key = { k: 'none' };

/** Tab: completes text there, takes an idle CLI's suggestion when empty. */
const tabKey = (ctx: KeyContext): Key => (ctx.working ? EDIT : FILL);

function charKey(c: number, ctx: KeyContext): Key {
  if (c === 0x0d) return EMPTY; // Enter
  if (c === 0x03) return EMPTY; // Ctrl+C
  if (c === 0x0a) return { k: 'add', n: 1 }; // Ctrl+J: a newline (the app's Shift+Enter)
  if (c === 0x7f || c === 0x08) return { k: 'back', n: 1 };
  if (c === 0x09) return tabKey(ctx);
  if (c < 0x20) return FILL_CTRL.has(c) ? FILL : EDIT;
  return { k: 'add', n: 1 };
}

function win32Key(vk: number, uc: number, cs: number, rc: number, ctx: KeyContext): Key {
  const n = Math.max(1, rc);
  if (vk === VK.UP || vk === VK.DOWN) return FILL;
  if (vk === VK.TAB) return cs & (ALT | CTRL | SHIFT) ? FILL : tabKey(ctx);
  if (uc === 0x0d) return cs & (ALT | CTRL | SHIFT) ? { k: 'add', n } : EMPTY;
  if (uc === 0x08 || uc === 0x7f || vk === VK.BACK) return cs & (ALT | CTRL) ? EDIT : { k: 'back', n };
  if ([VK.LEFT, VK.RIGHT, VK.HOME, VK.END, VK.DELETE, VK.PGUP, VK.PGDN].includes(vk)) return EDIT;
  if (uc === 0) return NONE; // a modifier or function key alone
  if (uc < 0x20) return uc === 0x0a ? { k: 'add', n } : charKey(uc, ctx);
  // Alt/Ctrl with a character is a command, or AltGr typing: not counted.
  if (cs & (ALT | CTRL)) return FILL;
  return { k: 'add', n };
}

function csiKey(params: string, final: string): Key {
  if (/^[?>=<]/.test(params)) return NONE; // private: replies, modes
  switch (final) {
    case 'A': case 'B': return FILL; // ↑/↓: history recall
    case 'C': case 'D': case 'H': case 'F': case 'Z': return EDIT; // ←/→, Home/End, Shift+Tab
    case '~': return EDIT; // Home/End/Delete/Insert/PgUp/PgDn, F-keys
    case 'u': return FILL; // a CSI-u key event: not followed here
    case 'M': return /^\d+;\d+;\d+$/.test(params) ? EDIT : NONE; // urxvt mouse
    default: return NONE; // focus (I/O) and the rest
  }
}

function* keys(data: string, ctx: KeyContext): Generator<Key> {
  for (const m of data.matchAll(TOKEN)) {
    const s = m[0];
    if (m[1] !== undefined) yield m[1] === '' ? NONE : FILL; // paste
    else if (s.startsWith('\x1b]') || /^\x1b[P_^X]/.test(s)) yield NONE;
    else if (m[2] !== undefined) {
      if (m[5] !== '1') yield NONE; // key up
      else yield win32Key(Number(m[2]), Number(m[4]), Number(m[6]), Number(m[7]), ctx);
    } else if (m[8] !== undefined) {
      const b = Number(m[8]);
      // A button press (not a release, a move or the wheel) may place the cursor.
      yield m[9] === 'M' && (b & (32 | 64)) === 0 ? EDIT : NONE;
    } else if (m[10] !== undefined) {
      const b = m[10].charCodeAt(0) - 32;
      yield (b & 3) !== 3 && (b & (32 | 64)) === 0 ? EDIT : NONE;
    } else if (m[12] !== undefined) yield csiKey(m[11] ?? '', m[12]);
    else if (m[13] !== undefined) yield m[13] === 'A' || m[13] === 'B' ? FILL : 'CDHF'.includes(m[13]) ? EDIT : NONE;
    else if (m[14] !== undefined) {
      const c = m[14].charCodeAt(0);
      if (c === 0x0d) yield { k: 'add', n: 1 }; // Alt+Enter: a newline
      else if (c < 0x20 || c === 0x7f) yield EDIT; // Alt+Backspace, Esc Esc …
      else yield FILL; // Alt+key, or Esc and a character together
    } else if (s === '\x1b') yield EDIT;
    else yield charKey(s.codePointAt(0) ?? 0, ctx);
  }
}

/** `data` without terminal replies, focus and mouse reports: what is left
 *  came from the user's keyboard (or a paste). Empty = not the user. */
/** The user asked the CLI to stop: Esc (a lone ESC byte, or ConPTY's
 *  win32-input-mode Esc key-down) or Ctrl+C (the byte, or its win32 key-down).
 *  A lone ESC only: arrow keys and other sequences start with one too. */
export function isInterruptKey(data: string): boolean {
  const keys = userKeys(data);
  return keys === '\x1b' || keys.includes('\x03')
    || /\x1b\[27;\d+;27;1;/.test(keys) || /\x1b\[67;\d+;3;1;/.test(keys);
}

export function userKeys(data: string): string {
  return data.replace(REPLY, '').replace(POINTER, '');
}

/** `data` without the terminal's replies to the CLI (mouse and focus stay:
 *  a click may move the composer's cursor). */
export function withoutReplies(data: string): string {
  return data.replace(REPLY, '');
}

/** True when the whole chunk is the terminal answering the CLI's queries. */
export function isTerminalReply(data: string): boolean {
  return data.length > 0 && data.replace(REPLY, '') === '';
}

/** How much unsent text the composer holds after `data` (terminal replies
 *  removed), given `prev`: 0 = empty, a character count, or UNKNOWN. */
export function composerAfter(prev: number, data: string, ctx: KeyContext = {}): number {
  let n = prev;
  for (const key of keys(data, ctx)) {
    switch (key.k) {
      case 'empty': n = 0; break;
      case 'add': n += key.n; break;
      case 'back': if (n !== UNKNOWN) n = Math.max(0, n - key.n); break;
      case 'edit': if (n > 0) n = UNKNOWN; break;
      case 'fill': n = UNKNOWN; break;
      case 'none': break;
    }
  }
  return n;
}
