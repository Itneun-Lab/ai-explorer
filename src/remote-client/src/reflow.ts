/**
 * "글" view: turns the rows of an xterm buffer back into the lines the CLI
 * printed, so the phone can re-wrap them at its own width.
 *
 * Only the parts of xterm's IBuffer / IBufferLine used here, so tests can pass
 * plain objects.
 */
export interface CellLike {
  getChars(): string;
  getWidth(): number;
}

export interface LineLike {
  /** This row continues the previous one (xterm auto-wrapped there). */
  isWrapped: boolean;
  /** Columns of the row (xterm: the terminal width). */
  length?: number;
  translateToString(trimRight?: boolean): string;
  getCell?(x: number): CellLike | undefined;
}

export interface BufferLike {
  length: number;
  getLine(i: number): LineLike | undefined;
}

/**
 * Untrimmed text of a row that the next row continues. When a wide character
 * (Korean, CJK) did not fit in the last column, xterm wrapped it and left that
 * last cell empty; its ' ' is padding, not text.
 */
function continuedRowText(line: LineLike): string {
  const text = line.translateToString(false);
  if (line.getCell && typeof line.length === 'number' && line.length > 0) {
    const last = line.getCell(line.length - 1);
    if (last && last.getWidth() === 1 && last.getChars() === '' && text.endsWith(' ')) {
      return text.slice(0, -1);
    }
  }
  return text;
}

export function reflow(buffer: BufferLike): string {
  const out: string[] = [];
  let current: string | null = null;

  const flush = (): void => {
    if (current !== null) out.push(current.replace(/ +$/, ''));
    current = null;
  };

  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const next = buffer.getLine(i + 1);
    const continued = next?.isWrapped === true;
    // A row is untrimmed only when the next row continues it: a space at the
    // wrap boundary is part of the text ("hello " + "world").
    const text = continued ? continuedRowText(line) : line.translateToString(true);
    if (line.isWrapped && current !== null) {
      current += text;
    } else {
      flush();
      current = text;
    }
  }
  flush();

  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}
