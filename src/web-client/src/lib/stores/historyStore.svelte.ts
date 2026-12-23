import { HttpClient } from '../api/httpClient';
import type { HistoryEntry, Tool } from '../api/types';

export class HistoryStore {
  entries = $state<HistoryEntry[]>([]);

  constructor(private readonly client = new HttpClient()) {}

  async load(): Promise<void> {
    this.entries = await this.client.getHistory();
  }

  byTool(tool: Tool): HistoryEntry[] {
    return this.entries.filter((e) => e.tool === tool).sort((a, b) => b.usedAt - a.usedAt);
  }

  async add(tool: Tool, name: string, path: string): Promise<void> {
    const usedAt = Date.now();
    await this.client.addHistory({ tool, name, path, usedAt });
    this.entries = [
      { tool, name, path, usedAt },
      ...this.entries.filter((e) => !(e.tool === tool && e.path === path)),
    ];
  }

  async remove(tool: Tool, path: string): Promise<void> {
    await this.client.deleteHistory(tool, path);
    this.entries = this.entries.filter((e) => !(e.tool === tool && e.path === path));
  }
}

export const historyStore = new HistoryStore();
