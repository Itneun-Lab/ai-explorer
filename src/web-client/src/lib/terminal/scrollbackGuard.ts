/**
 * Streaming filter that removes `ESC[3J` (clear-scrollback) from PTY output.
 *
 * codex trims its inline history with a full `CSI 2J` + `CSI 3J` clear and
 * redraws only the latest frame ("Earlier messages are available — press
 * ctrl+t…"). Honoring the 3J wipes xterm's local scrollback, which the user
 * experiences as "the scrollbar suddenly jumped to the top and history is
 * gone". Stripping ONLY the 3J keeps the TUI rendering intact (2J still
 * clears the visible screen) while scrollback and scroll position survive.
 *
 * Chunks can end mid-sequence, so a trailing prefix of ESC[3J is held back
 * and re-examined together with the next chunk — xterm's own parser buffers
 * partial sequences across writes the same way, so delaying those ≤3 bytes
 * changes nothing visually. A held prefix that turns out to be a different
 * sequence (e.g. ESC[3m italics split across chunks) is emitted intact.
 */
const SEQ = '\x1b[3J';

export class Csi3JStripper {
  private carry = '';

  push(data: string): string {
    let s = this.carry + data;
    this.carry = '';
    s = s.split(SEQ).join('');
    for (let n = SEQ.length - 1; n >= 1; n--) {
      if (s.endsWith(SEQ.slice(0, n))) {
        this.carry = SEQ.slice(0, n);
        s = s.slice(0, s.length - n);
        break;
      }
    }
    return s;
  }
}
