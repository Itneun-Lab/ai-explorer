/**
 * VS Code-style IME proxy input. xterm's own textarea is bypassed for typing;
 * a separate invisible textarea catches keystrokes, accumulates Korean
 * (and other CJK) composition state in isolation, and only sends the
 * final composed text to the PTY on `compositionend`.
 *
 * The point is to keep partial 자모 (ㄱ, ㅏ, …) from leaking into the PTY
 * mid-composition. Without this, the CLI receives interim characters,
 * echoes them, and the visible text on screen races with what the IME
 * still believes is "in flight" — the classic 한글 깨짐 symptom.
 *
 * Ported from the Electron build (src\renderer\lib\
 * terminal\ProxyInput.ts) with one web-specific tweak: we send paste-burst
 * detection straight through here too, since the web build doesn't have a
 * separate ClipboardHandler routing pastes around us.
 */

type SendToPty = (data: string) => void;
type HandleCtrlC = (e: KeyboardEvent) => void;

import { stripEscapes } from './copyPaste';
import { getWindowsBuild } from './platformInfo';
import { WIN32_CTRL_J, WIN32_ESCAPE } from './win32Input';
import { flog } from '../diag/focusLog';

/**
 * Drops the second copy of a composition commit.
 *
 * Clicking while a 한글 syllable is still composing makes the Windows IME
 * commit it twice: `compositionend` carries the syllable, then the same text
 * arrives again a few ms later as a plain `insertText` input — the CLI got
 * "성능능" (seen 7× in session logs: same syllable twice within 3–8ms, right
 * before the click's focus/mouse reports). Real typing always produces a
 * keydown first, so text equal to the last commit, arriving with no keydown
 * in between and within a short window, is the IME echo and is dropped.
 */
export class CommitDeduper {
  private last: { text: string; at: number } | null = null;

  constructor(private readonly windowMs = 100) {}

  /** A composition was committed with `text`. */
  committed(text: string, now: number): void {
    this.last = { text, at: now };
  }

  /** Any keydown ends the echo window — what follows is real typing. */
  keydown(): void {
    this.last = null;
  }

  /** True when `text` is the IME's duplicate of the last commit. */
  isEcho(text: string, now: number): boolean {
    const l = this.last;
    if (!l) return false;
    this.last = null; // at most one echo per commit
    return text === l.text && now - l.at <= this.windowMs;
  }
}

export class ProxyInput {
  private container: HTMLDivElement | null = null;
  private input: HTMLTextAreaElement | null = null;
  private isComposing = false;
  private readonly dedupe = new CommitDeduper();

  constructor(
    private readonly sendToPty: SendToPty,
    private readonly handleCtrlC?: HandleCtrlC,
    private readonly scrollToBottom?: () => void,
  ) {}

  attach(parentEl: HTMLElement): void {
    // The container is a zero-height bottom strip so the absolutely-positioned
    // textarea can sit at the bottom of the terminal (where the prompt usually
    // is). overflow:visible lets the IME's own composition overlay extend up
    // into the terminal area. The actual textarea is opacity:0 / 1×1px — only
    // the focus matters, no rendered glyphs.
    this.container = document.createElement('div');
    this.container.className = 'proxy-input-container';
    this.container.style.cssText =
      'position:absolute;bottom:0;left:0;width:100%;height:0;overflow:visible;z-index:10;pointer-events:none;';

    this.input = document.createElement('textarea');
    this.input.className = 'proxy-input';
    this.input.rows = 1;
    this.input.setAttribute('autocapitalize', 'off');
    this.input.setAttribute('autocorrect', 'off');
    this.input.setAttribute('autocomplete', 'off');
    this.input.setAttribute('spellcheck', 'false');
    // bottom:0 keeps the 1px textarea INSIDE the terminal box. Without it the
    // textarea sits at its static position — just below the zero-height
    // strip — and pokes 1px past the container, which made .terminal-container
    // show a second (outer) vertical scrollbar next to xterm's own.
    this.input.style.cssText =
      'position:absolute;bottom:0;left:0;opacity:0;width:1px;height:1px;padding:0;margin:0;border:none;outline:none;resize:none;pointer-events:auto;';

    this.container.appendChild(this.input);
    parentEl.appendChild(this.container);

    // Composition can't survive the textarea losing focus — if a blur arrives
    // while we still think we're composing, the `compositionend` that should
    // have cleared the flag was lost. Reset here so focus doesn't come back to
    // a stuck-composing input. (Secondary net; the keydown check above is the
    // primary self-heal.)
    this.input.addEventListener('blur', () => {
      if (this.isComposing) {
        this.isComposing = false;
        flog('comp-blur-reset');
      }
    });

    this.input.addEventListener('compositionstart', () => {
      this.isComposing = true;
      flog('comp-start');
    });

    this.input.addEventListener('compositionend', (e: CompositionEvent) => {
      this.isComposing = false;
      flog('comp-end', { len: e.data?.length ?? 0 });
      if (e.data) {
        if (this.dedupe.isEcho(e.data, performance.now())) {
          flog('comp-echo-dropped', { via: 'compositionend' });
        } else {
          this.scrollToBottom?.();
          this.sendToPty(e.data);
          this.dedupe.committed(e.data, performance.now());
        }
      }
      // Some browsers also fire an `input` event right after this for the
      // composed value. Clearing here makes that input event a no-op.
      this.input!.value = '';
    });

    this.input.addEventListener('input', (e: Event) => {
      const ev = e as InputEvent;
      // Plain typing (no IME involved) lands here as `inputType=insertText`.
      // We also need to ignore `insertLineBreak` because Enter is handled in
      // keydown below and we send '\r' there — letting the input event also
      // send '\n' would double-submit.
      if (this.isComposing) return;
      if (ev.inputType === 'insertLineBreak') return;
      const val = this.input!.value;
      if (val && this.dedupe.isEcho(val, performance.now())) {
        flog('comp-echo-dropped', { via: 'input' });
      } else if (val) {
        this.scrollToBottom?.();
        this.sendToPty(val);
      }
      this.input!.value = '';
    });

    this.input.addEventListener('keydown', (e: KeyboardEvent) => {
      this.dedupe.keydown();
      // Stuck-composition self-heal. If `compositionend` is ever lost (focus
      // stolen mid-조합, a dropped event under load), our `isComposing` flag
      // stays true and every subsequent key is swallowed — Korean stops
      // composing and only a non-composing char (e.g. '?') breaks it free.
      // The native `KeyboardEvent.isComposing` is true ONLY during a real IME
      // composition, so when ours disagrees (we say composing, the browser
      // doesn't) the flag is stale — clear it and let this key through.
      if (this.isComposing && !e.isComposing) {
        this.isComposing = false;
        flog('comp-stuck-reset', { key: e.key });
      }
      if (this.isComposing) {
        // Block Ctrl/Meta shortcuts during composition. Ctrl+Z would undo the
        // in-flight 한글 jamo and leave the IME state inconsistent; Ctrl+A
        // selects the (invisible) composition. Letting either through is the
        // single biggest source of "글자가 갑자기 사라짐" reports.
        if (e.ctrlKey || e.metaKey) e.preventDefault();
        return;
      }

      const specialKeys: Record<string, string> = {
        Enter: '\r',
        Backspace: '\x7f',
        Tab: '\t',
        Escape: '\x1b',
        ArrowUp: '\x1b[A',
        ArrowDown: '\x1b[B',
        ArrowRight: '\x1b[C',
        ArrowLeft: '\x1b[D',
        Home: '\x1b[1~',
        End: '\x1b[4~',
        Delete: '\x1b[3~',
        PageUp: '\x1b[5~',
        PageDown: '\x1b[6~',
      };

      // Shift+Enter → newline. We send the SAME win32 key event as Ctrl+J,
      // because BOTH CLIs treat Ctrl+J as newline: codex (console-event
      // reader) sees a Ctrl+J key event, and claude/cmd (byte readers) get
      // LF (\n) cooked back by ConPTY — which claude maps to newline
      // (chat:newline's default key is Ctrl+J). The old WIN32_SHIFT_ENTER
      // carried CR (\r): fine for codex, but ConPTY cooked it to \r for
      // claude, which read it as Enter and SUBMITTED instead of inserting a
      // newline. LF fixes claude while staying a newline for codex.
      // Non-Windows hosts fall through to the plain-Enter mapping below.
      if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey
          && getWindowsBuild() !== null) {
        e.preventDefault();
        this.scrollToBottom?.();
        this.sendToPty(WIN32_CTRL_J);
        return;
      }

      // Escape as a win32 key event on Windows hosts — a bare 0x1b byte is
      // ambiguous ("sequence start?") and ConPTY swallows it, so Esc never
      // reached console-event readers like codex at all.
      if (e.key === 'Escape' && getWindowsBuild() !== null) {
        e.preventDefault();
        this.sendToPty(WIN32_ESCAPE);
        return;
      }

      const mapped = specialKeys[e.key];
      if (mapped !== undefined) {
        e.preventDefault();
        this.scrollToBottom?.();
        this.sendToPty(mapped);
        return;
      }

      if (e.ctrlKey && !e.altKey && !e.metaKey) {
        const key = e.key.toLowerCase();
        // Ctrl+C is delegated upward: it should copy the xterm selection (if
        // any) rather than send SIGINT to the CLI. The TerminalInstance owns
        // the selection + clipboard logic, so it gets to decide.
        // e.code too — with the Korean IME on, e.key can be the jamo (ㅊ) —
        // but only when e.key isn't a Latin letter: on Dvorak and the like
        // the physical C key types another letter (Ctrl+J there is Ctrl+J).
        if (key === 'c' || (e.code === 'KeyC' && !/^[a-z]$/.test(key))) {
          this.handleCtrlC?.(e);
          return;
        }
        // Ctrl+V — paste flows through the document-level paste handler in
        // TerminalInstance which redirects to term.paste(). We just don't
        // turn it into ^V here.
        if (key === 'v') {
          // Allow the browser's native paste event to fire on this textarea;
          // TerminalInstance's capture-phase listener will pick it up.
          return;
        }

        // Ctrl+J → codex "insert newline". Same win32-input-mode story as
        // Shift+Enter above: the raw 0x0A control byte never becomes a
        // "J + Ctrl" console key event through ConPTY, so codex ignored it
        // (verified against codex v0.147.0). Encode the real key instead.
        if (key === 'j' && getWindowsBuild() !== null) {
          e.preventDefault();
          this.scrollToBottom?.();
          this.sendToPty(WIN32_CTRL_J);
          return;
        }

        // Ctrl+letter → corresponding control character (Ctrl+A = 0x01, etc).
        if (key.length === 1 && key >= 'a' && key <= 'z') {
          e.preventDefault();
          const code = String.fromCharCode(key.charCodeAt(0) - 96);
          this.scrollToBottom?.();
          this.sendToPty(code);
        }
      }
    });

    // Paste arriving at this textarea: forward to PTY via bracketed paste.
    // Bracketed paste wrapping (CSI 200~ … 201~) is what makes Claude / Codex
    // render the "[Pasted text …]" placeholder. We don't have term.paste()
    // here because we're not the xterm textarea; emit the wrappers ourselves.
    this.input.addEventListener('paste', (e: ClipboardEvent) => {
      const raw = e.clipboardData?.getData('text/plain');
      if (!raw) return;
      e.preventDefault();
      const text = stripEscapes(raw);
      if (!text) return;
      // Bracketed-paste mode is set by the CLI; if it isn't on, the wrappers
      // are harmless (most modern shells strip them silently). Erring on the
      // side of wrapping matches xterm.js's own behavior.
      this.scrollToBottom?.();
      this.sendToPty(`\x1b[200~${text}\x1b[201~`);
    });
  }

  focus(): void {
    this.input?.focus({ preventScroll: true });
  }

  hasFocus(): boolean {
    return this.input !== null && document.activeElement === this.input;
  }

  detach(): void {
    this.container?.remove();
    this.container = null;
    this.input = null;
  }
}
