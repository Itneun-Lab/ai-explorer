import { HttpClient } from '../api/httpClient';
import type { ToolVersionInfo } from '../api/types';

class ToolVersionsStore {
  versions = $state<ToolVersionInfo[]>([]);
  loaded = $state<boolean>(false);
  checking = $state<boolean>(false);
  /** Tool currently being updated, or null. Daemon also enforces single-flight. */
  updating = $state<string | null>(null);

  private readonly client = new HttpClient();

  async load(): Promise<void> {
    this.versions = await this.client.getToolVersions();
    this.loaded = true;
  }

  async refresh(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try { this.versions = await this.client.getToolVersions(true); }
    finally { this.checking = false; }
  }

  /** Rethrows HttpError so callers can branch on 'sessions-running'. */
  async update(tool: string, opts: { force?: boolean } = {}): Promise<string | null> {
    if (this.updating) throw new Error('이미 업데이트가 진행 중입니다.');
    this.updating = tool;
    try {
      const r = await this.client.updateTool(tool, opts.force ?? false);
      await this.refresh();
      return r.version;
    } finally {
      this.updating = null;
    }
  }

  /** Outdated CLIs the app can update — npm installs only; one from its own
   *  installer updates itself. */
  updatable(): ToolVersionInfo[] {
    return this.versions.filter((v) => v.updateAvailable && v.managed === 'npm');
  }
}

export const toolVersionsStore = new ToolVersionsStore();
