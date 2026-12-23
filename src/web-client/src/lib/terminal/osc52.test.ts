import { describe, expect, it } from 'vitest';
import { parseOsc52CopyPayload } from './osc52';

/**
 * OSC 52 sequence body (everything after "52;") is "<selection>;<base64>",
 * e.g. a real sequence is `ESC ] 52 ; c ; aGVsbG8= BEL` and the parser hands
 * our handler the string "c;aGVsbG8=".
 */
function b64(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64');
}

describe('parseOsc52CopyPayload', () => {
  it('decodes a plain ASCII payload', () => {
    expect(parseOsc52CopyPayload(`c;${b64('hello')}`)).toBe('hello');
  });

  it('decodes a Korean (multi-byte UTF-8) payload correctly', () => {
    // This is exactly the class of bug this session kept hitting — a naive
    // atob()-only decode would mangle multi-byte characters.
    expect(parseOsc52CopyPayload(`c;${b64('정렬 기능 테스트')}`)).toBe('정렬 기능 테스트');
  });

  it('accepts any selection target (p, s, cut buffers) — Windows has one system clipboard', () => {
    expect(parseOsc52CopyPayload(`p;${b64('primary selection text')}`)).toBe('primary selection text');
  });

  it('returns null for a read request ("?") — reads are intentionally unsupported', () => {
    expect(parseOsc52CopyPayload('c;?')).toBeNull();
  });

  it('returns null for an empty payload', () => {
    expect(parseOsc52CopyPayload('c;')).toBeNull();
  });

  it('returns null when there is no selection/payload separator', () => {
    expect(parseOsc52CopyPayload('nosemicolonhere')).toBeNull();
  });

  it('returns null for malformed base64 instead of throwing', () => {
    expect(parseOsc52CopyPayload('c;not-valid-base64!!!')).toBeNull();
  });
});
