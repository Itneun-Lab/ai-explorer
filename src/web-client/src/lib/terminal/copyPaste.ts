/**
 * Clipboard paths of a terminal tab: Ctrl+C copy, and the paste event handler.
 * Split out of TerminalInstance, which wires them to its xterm and ws.
 */
import { HttpClient } from '../api/httpClient';
import { toastStore } from '../stores/toastStore.svelte';
import { encodePasteForCodex } from './win32Input';
import { extractPathsFromClipboardData, quotePaths } from './clipboardPaths';

/**
 * Copy `text` to the system clipboard. Tries the modern async clipboard API
 * (https / localhost) next to a synchronous execCommand path, which also works
 * where `navigator.clipboard` is unavailable or rejected. `host` is the
 * terminal's element: focus goes back to its xterm helper textarea afterwards.
 */
export function copyToClipboard(text: string, host: HTMLElement, sid: string): void {
  if (!text) return;
  // execCommand runs synchronously, right here inside the Ctrl+C keydown's
  // call stack — it always has a valid user gesture to work with. We used
  // to try it only as a `.catch()` fallback after `navigator.clipboard
  // .writeText()` rejected, but that fallback runs in a later microtask,
  // *outside* the original gesture — Chromium can then silently fail
  // execCommand there (it returns false, doesn't throw), so a rejected
  // writeText meant copy silently did nothing. Running execCommand
  // unconditionally and first removes that gap; writeText() is still
  // attempted afterwards as a best-effort "upgrade" (harmless no-op if it
  // also succeeds, since it writes the same text).
  const execOk = copyViaExec(text, host);
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).catch(() => { /* execOk already covered this */ });
  }
  if (!execOk) {
    toastStore.show('클립보드 복사에 실패했습니다. 다시 선택한 뒤 시도해 주세요.');
    console.error('[xterm] copy failed: execCommand(\'copy\') returned false', { sid });
  }
}

/** Returns whether the copy actually succeeded — `document.execCommand`
 *  fails by returning `false`, not by throwing, so callers must check it
 *  rather than assuming success once no exception was thrown. */
function copyViaExec(text: string, host: HTMLElement): boolean {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  document.body.removeChild(ta);
  // Restore focus so the user can keep typing into the terminal — but with
  // preventScroll, so the xterm viewport doesn't snap to the cursor row
  // (the textarea sits there) and clobber the user's scrollback position.
  const helper = host.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
  helper?.focus({ preventScroll: true });
  return ok;
}

/**
 * Pasted text without the bytes that start an escape sequence (ESC, and CSI's
 * one-byte form). Copied text can carry them unseen; an ESC[201~ in it would
 * end the bracketed paste, and what follows would reach the CLI as typed keys,
 * Enter included. The daemon does the same (promptInput.ts).
 */
export function stripEscapes(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x1b\x9b]/g, '');
}

/** What pasting needs from the terminal. */
export interface PasteTarget {
  /** xterm's `paste`: wraps in bracketed-paste sequences when the CLI asked. */
  paste(text: string): void;
  scrollToBottom(): void;
}

/**
 * Paste text into a terminal: encoded key events for codex on Windows
 * (`codexKeyEvents`, see encodePasteForCodex), xterm's bracketed paste for
 * everything else.
 */
export function pasteText(
  target: PasteTarget,
  codexKeyEvents: boolean,
  send: (data: string) => void,
  text: string,
): void {
  if (!codexKeyEvents) {
    const clean = stripEscapes(text);
    if (clean) target.paste(clean);
    return;
  }
  const data = encodePasteForCodex(text);
  if (!data) return;
  target.scrollToBottom();
  send(data);
}

/**
 * The document-level (capture phase) paste listener for one terminal.
 *
 * xterm.js attaches its own paste handler to the helper textarea at target
 * level. By the time the event reaches any element above it on bubble, xterm
 * has typically consumed it. We peek here first; only the cases we actually
 * want to override (file paths from the OS clipboard, codex on Windows, text
 * with escape bytes in it) are hijacked, everything else falls through to xterm normally — which routes
 * through `term.paste()` so xterm wraps the text in bracketed-paste escape
 * sequences (CSI 200~ … 201~) when the CLI has enabled bracketed paste mode.
 * Claude / agy rely on those brackets to render the "[Pasted text #N +N
 * lines]" placeholder instead of dumping the raw lines into their prompt.
 *
 * Only events whose target is inside `el` are looked at, so pastes into
 * settings inputs / modals still work.
 *
 * If the clipboard payload looks like file/folder references (the user
 * copied items in Windows Explorer), it becomes a space-separated list of
 * double-quoted paths instead of raw text; see extractPathsFromClipboardData.
 */
export function createPasteHandler(opts: {
  el: HTMLElement;
  /** codex tab on a Windows host — every text paste is encoded. */
  codexPasteActive: () => boolean;
  paste: (text: string) => void;
}): (ev: ClipboardEvent) => void {
  return (ev: ClipboardEvent): void => {
    const target = ev.target as Node | null;
    if (!target || !opts.el.contains(target)) return;

    const paths = extractPathsFromClipboardData(ev.clipboardData);
    if (paths.length > 0) {
      // Hijack: paste a quoted path list instead of letting xterm paste
      // raw filenames (or nothing, if browser security stripped them).
      ev.preventDefault();
      ev.stopPropagation();
      opts.paste(quotePaths(paths));
      return;
    }

    // codex on Windows: every text paste is encoded here, whichever
    // textarea has focus — the proxy's bracketed paste and xterm's own
    // (newline → CR) both send Enter keys that codex can take as submit.
    const plain = ev.clipboardData?.getData('text/plain');
    // Text with escape bytes goes the same way: xterm would paste them as is.
    if (plain && (opts.codexPasteActive() || stripEscapes(plain) !== plain)) {
      ev.preventDefault();
      ev.stopPropagation();
      opts.paste(plain);
      return;
    }

    // The user copied files from Explorer but the browser only exposed the
    // File objects, not their paths (plain browsers strip them for security;
    // the Electron shell already resolved them above via the webUtils
    // bridge). Last resort for the SAME-PC browser client: ask the daemon — a
    // local process — to read the OS clipboard's file-drop list. Loopback-only
    // on the server; a remote browser gets 403/empty here and falls through
    // to the toast hint.
    const onlyFiles =
      (ev.clipboardData?.files?.length ?? 0) > 0 &&
      !(ev.clipboardData?.getData('text/plain'));
    if (onlyFiles) {
      ev.preventDefault();
      ev.stopPropagation();
      void clipboardHttp().getClipboardFilePaths()
        .then((daemonPaths) => {
          if (daemonPaths.length > 0) opts.paste(quotePaths(daemonPaths));
          else showCopyAsPathHint();
        })
        .catch(() => showCopyAsPathHint());
      return;
    }

    // Plain text paste — let xterm handle it via its own listener.
  };
}

/** Lazy singleton — paste fallback is rare, no need to hold a client per terminal. */
let clipboardHttpClient: HttpClient | null = null;
function clipboardHttp(): HttpClient {
  if (!clipboardHttpClient) clipboardHttpClient = new HttpClient();
  return clipboardHttpClient;
}

function showCopyAsPathHint(): void {
  toastStore.show('브라우저 보안상 파일 경로를 직접 가져올 수 없습니다. 탐색기에서 Shift+우클릭 → "경로로 복사"를 써주세요.');
}
