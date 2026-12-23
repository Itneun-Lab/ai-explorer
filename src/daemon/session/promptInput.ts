/**
 * The bytes a tab schedule types into a CLI: the same as a person pasting the
 * prompt (Enter is sent separately, once the CLI has taken the paste in — see
 * SessionManager.deliverPrompt).
 */
import { encodePasteForCodex } from './win32Input.js';

/** Prompt text as stored and sent: no BOM, LF line breaks, no control
 *  characters but line breaks and tabs (an ESC would interrupt the CLI), no
 *  trailing whitespace. */
export function cleanPrompt(prompt: string): string {
  return prompt
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .trimEnd();
}

/** claude: a bracketed paste (line breaks as CR, as xterm pastes them).
 *  codex on Windows: key events, line breaks as Ctrl+J (encodePasteForCodex). */
export function pasteBytes(tool: 'claude' | 'codex', prompt: string, win32: boolean): string {
  const text = cleanPrompt(prompt);
  return tool === 'codex' && win32
    ? encodePasteForCodex(text)
    : `\x1b[200~${text.replace(/\n/g, '\r')}\x1b[201~`;
}
