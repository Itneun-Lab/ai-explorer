/**
 * When a tab gets its ✓ (work done) or ! (needs input) mark, tell the paired
 * phones — but only while the PC is not being used (no input for 3 minutes,
 * or locked). Marks raised while it is in use wait; when it stops being used
 * the ones still unseen on the PC go out, several as one notice. Only the tab
 * name and the state go out, never CLI output.
 */
export type MarkKind = 'done' | 'input';

export interface NoticePayload { title: string; body: string; tabId: string | null; tag: string }

export interface NotifierDeps {
  pcInUse(): boolean;
  /** The tab's ✓/! mark of this kind is still shown on the PC (not seen there). */
  isUnseen(tabId: string, kind: MarkKind): boolean;
  send(p: NoticePayload): void;
}

const NAME_MAX = 60;
const SYMBOL: Record<MarkKind, string> = { done: '✓', input: '!' };
const BODY: Record<MarkKind, string> = { done: '✓ 작업이 끝났습니다', input: '! 확인이 필요합니다' };

function cut(s: string): string { return s.length > NAME_MAX ? `${s.slice(0, NAME_MAX - 1)}…` : s; }

export class RemoteNotifier {
  /** Insertion order = the order the marks came; a repeat moves to the end. */
  private held = new Map<string, { name: string; kind: MarkKind }>();

  constructor(private readonly deps: NotifierDeps) {}

  onMark(tabId: string, name: string, kind: MarkKind): void {
    if (!this.deps.pcInUse()) {
      this.held.delete(tabId);
      this.deps.send({ title: cut(name), body: BODY[kind], tabId, tag: tabId });
      return;
    }
    this.held.delete(tabId);
    this.held.set(tabId, { name, kind });
  }

  /** Call every few seconds and when the PC's use state may have changed. */
  tick(): void {
    if (this.held.size === 0 || this.deps.pcInUse()) return;
    const due = [...this.held].filter(([id, h]) => this.deps.isUnseen(id, h.kind));
    this.held.clear();
    if (due.length === 0) return;
    const only = due.length === 1 ? due[0] : undefined;
    if (only) {
      const [id, h] = only;
      this.deps.send({ title: cut(h.name), body: BODY[h.kind], tabId: id, tag: id });
      return;
    }
    this.deps.send({
      title: `AI Explorer 탭 ${due.length}개`,
      body: due.map(([, h]) => `${cut(h.name)} ${SYMBOL[h.kind]}`).join(', '),
      tabId: null,
      tag: 'held',
    });
  }

  /** Tabs whose notice is held, in the order they came (for the "seen on the PC" check). */
  heldIds(): string[] { return [...this.held.keys()]; }

  clear(): void { this.held.clear(); }
}
