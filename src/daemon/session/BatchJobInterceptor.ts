/** Called when the interceptor wants to write a response back to the PTY. */
export type WriteToPty = (data: string) => void;

const TRIGGERS = [
  'Terminate batch job (Y/N)?',
  '끝내시겠습니까 (Y/N)?',
];

/**
 * Detects Windows "Terminate batch job (Y/N)?" prompts in PTY output and
 * automatically answers "N" so the process does not hang.
 * Keeps a rolling output buffer per session (last 200 chars) to detect
 * patterns split across multiple chunks.
 */
export class BatchJobInterceptor {
  private outputBuffers = new Map<string, string>();

  constructor(private readonly writeToPty: WriteToPty) {}

  /** Process incoming PTY data; returns what should be forwarded onward. */
  process(id: string, data: string): string {
    if (process.platform !== 'win32') return data;

    let buf = (this.outputBuffers.get(id) ?? '') + data;
    if (buf.length > 200) buf = buf.slice(-200);
    this.outputBuffers.set(id, buf);

    if (TRIGGERS.some((t) => buf.includes(t))) {
      this.writeToPty('N\r');
      this.outputBuffers.set(id, '');
      return '\x1b[2K\r';
    }

    return data;
  }

  remove(id: string): void {
    this.outputBuffers.delete(id);
  }
}
