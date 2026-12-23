import { HttpClient } from '../api/httpClient';

/**
 * Tracks whether each AI CLI is installed on the daemon host. The UI
 * uses this to grey out tool buttons in the new-tab menu and the pane
 * assignment dropdown. A POST /api/sessions returning 409 'not-installed'
 * triggers {@link refresh}() so the cache catches up after a winget install.
 */
export type AiTool = 'claude' | 'codex' | 'agy' | 'opencode';
export type AvailabilityMap = Record<AiTool, boolean>;

/** Treat as unknown until first fetch — UI shouldn't grey out tools
 *  during the initial fetch race or the menu would flicker. */
const PENDING: AvailabilityMap = { claude: true, codex: true, agy: true, opencode: true };

class ToolAvailabilityStore {
  /** Default to "all available" so the UI doesn't flash disabled state
   *  during the initial round-trip. The actual values land after load(). */
  availability = $state<AvailabilityMap>({ ...PENDING });
  loaded = $state<boolean>(false);

  constructor(private readonly client = new HttpClient()) {}

  /** Fetch availability once. Safe to call multiple times — daemon caches
   *  the underlying `where.exe` probes for 5 minutes. Call again at
   *  startup or after a user action that might have installed a CLI. */
  async load(): Promise<void> {
    try {
      this.availability = await this.client.getToolAvailability(false);
      this.loaded = true;
    } catch (err) {
      console.error('[tools] availability could not be read', err);
      // Keep optimistic defaults so the user can still
      // use the app; they'll get a 409 dialog if they actually pick a
      // missing tool, which then triggers a forced refresh.
    }
  }

  /** Force-refresh — invalidates the daemon-side cache. Use after the user
   *  manually installs a CLI or after a 409 'not-installed' response (the
   *  cache might have been stale and the tool is now genuinely missing). */
  async refresh(): Promise<void> {
    try {
      this.availability = await this.client.getToolAvailability(true);
      this.loaded = true;
    } catch (err) {
      console.error('[tools] availability could not be refreshed', err); // as in load()
    }
  }

  /** True iff the daemon has confirmed the tool is on PATH. Returns true
   *  before the first load() resolves to avoid menu-flicker. */
  isAvailable(tool: string): boolean {
    if (!this.loaded) return true;
    if (!(tool in this.availability)) return true; // unknown/non-AI tools (shell, cursor) always allowed
    return this.availability[tool as AiTool];
  }
}

export const toolAvailabilityStore = new ToolAvailabilityStore();
