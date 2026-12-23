/** A WebSocket stand-in for tests: the test drives open/message/close by hand. */
export class FakeSocket {
  static all: FakeSocket[] = [];
  static reset(): void { FakeSocket.all = []; }
  static last(): FakeSocket {
    const s = FakeSocket.all[FakeSocket.all.length - 1];
    if (!s) throw new Error('no socket');
    return s;
  }

  readyState = 0;
  sent: unknown[] = [];
  closedByClient = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  constructor(public url: string) {
    FakeSocket.all.push(this);
  }

  send(data: unknown): void { this.sent.push(data); }
  close(): void { this.closedByClient = true; this.readyState = 3; }

  open(): void { this.readyState = 1; this.onopen?.({}); }
  emit(msg: unknown): void { this.onmessage?.({ data: JSON.stringify(msg) }); }
  drop(): void { this.readyState = 3; this.onclose?.({}); }
}

export const makeFakeSocket = (url: string): WebSocket => new FakeSocket(url) as unknown as WebSocket;
