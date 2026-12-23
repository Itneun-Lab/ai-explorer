/**
 * Parses an OSC 52 "set clipboard" sequence body into decoded text, or null
 * if it isn't a copy request we support.
 *
 * xterm.js hands `registerOscHandler(52, cb)` everything after "52;" — i.e.
 * for the real escape sequence `ESC ] 52 ; c ; <base64> BEL`, `data` here is
 * `"c;<base64>"`. The first segment is the selection target (c=clipboard,
 * p=primary, s=select, 0-7=cut buffers); Windows has one system clipboard,
 * so we honor a copy request regardless of which target the CLI asked for.
 *
 * Read requests (payload `?`, the CLI asking to *read back* the current
 * clipboard) are intentionally unsupported and return null — letting any
 * program running in the terminal silently read the OS clipboard is a real
 * data-exfiltration risk, and no supported CLI in this app needs it.
 */
export function parseOsc52CopyPayload(data: string): string | null {
  const sep = data.indexOf(';');
  if (sep === -1) return null;
  const payload = data.slice(sep + 1);
  if (!payload || payload === '?') return null;
  try {
    const binary = atob(payload);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    // fatal:true rejects malformed UTF-8 instead of silently substituting
    // replacement characters — exactly the mojibake pattern this session
    // spent a long time diagnosing. A payload that fails here is treated as
    // unusable rather than pasted-in as garbage.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
