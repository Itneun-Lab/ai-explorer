import { MAX_CLOSED_TABS } from '../constants';
import type { Tool } from '../api/types';

export interface ClosedTab {
  tool: Tool;
  name: string;
  label: string;
  cwd: string;
  paneId: string;
}

export class ClosedTabsStore {
  buf = $state<ClosedTab[]>([]);

  get size(): number { return this.buf.length; }

  push(t: ClosedTab): void {
    const next = [...this.buf, t];
    if (next.length > MAX_CLOSED_TABS) next.shift();
    this.buf = next;
  }

  pop(): ClosedTab | undefined {
    if (this.buf.length === 0) return undefined;
    const last = this.buf[this.buf.length - 1];
    this.buf = this.buf.slice(0, -1);
    return last;
  }
}

export const closedTabsStore = new ClosedTabsStore();
