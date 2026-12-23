import { FOUR_PANE_IDS, type FourPaneId, type LayoutMode, type PaneAssignments, type Tool } from '../../../shared/settings';
import { isRetiredTool } from './retiredTools.svelte';

export { isRetiredTool, setRetiredTools } from './retiredTools.svelte';
export { FOUR_PANE_IDS, SUPPORTED_TOOLS } from '../../../shared/settings';
export type { FourPaneId, LayoutMode, PaneAssignments } from '../../../shared/settings';

/**
 * CLIs kept out of sight for now (OpenCode, 2026-12): not offered where a CLI
 * is picked, installed or set up. What a user already has stays visible and
 * keeps working — open tabs, a pane set to it, options they saved, its
 * version row once installed.
 *
 * An install made after the app became AI-only goes further: its retired
 * tools (isRetiredTool — cmd/PowerShell, Cursor, OpenCode) are hidden with
 * none of those exceptions, and the daemon refuses a new tab of them.
 */
export const HIDDEN_TOOLS: readonly Tool[] = ['opencode'];

export function isHiddenTool(t: string): boolean {
  return (HIDDEN_TOOLS as readonly string[]).includes(t) || isRetiredTool(t);
}

/** `all` without hidden CLIs — except `keep`, the value already chosen
 *  (never a retired one: this install can't open it). */
export function offeredTools<T extends string>(all: readonly T[], keep?: string | null): T[] {
  return all.filter((t) => !isRetiredTool(t) && (!isHiddenTool(t) || t === keep));
}

/** + 메뉴(자유 모드/미지정 pane)의 CLI 탭에 노출할 도구. cursor/shell은 주
 *  사용 대상이 아니라 탭에서 제외 — CLI 모드의 영역 할당에서는 여전히 선택
 *  가능하고, 할당된 pane의 + 메뉴도 기존대로 동작한다. 숨긴 CLI(HIDDEN_TOOLS)는
 *  최근 기록이 있을 때만 보인다(NewTabMenu). */
export const PICKER_TOOLS: readonly Tool[] = ['claude', 'codex', 'agy', 'opencode'];

// CLI accent colors — matches the Electron build (src/renderer/styles/theme.css).
// agy = Google Antigravity (uses Google brand red so it stands out from claude/codex).
export const TOOL_COLORS: Record<Tool, string> = {
  codex:    '#4fc1ff',
  claude:   '#ffa67d',
  agy:      '#ea4335',
  opencode: '#81c784',
  cursor:   '#dcdcaa',
  shell:    '#a0a0a0',
};

/**
 * Human-readable display names for each tool. The internal slug (`agy`) stays
 * unchanged in storage, types, and CSS class names; only the UI uses these.
 */
export const TOOL_LABELS: Record<Tool, string> = {
  codex:    'Codex',
  claude:   'Claude',
  agy:      'Antigravity',
  opencode: 'OpenCode',
  cursor:   'Cursor',
  shell:    'Shell',
};

export const TWO_PANE_IDS = ['pane-left', 'pane-right'] as const;
export const SINGLE_PANE_IDS = ['pane-only'] as const;

export const PANE_IDS_BY_MODE: Record<LayoutMode, readonly string[]> = {
  four: FOUR_PANE_IDS,
  two: TWO_PANE_IDS,
  single: SINGLE_PANE_IDS,
};

/**
 * Maps any pane id (across all layout modes) to its canonical four-pane slot,
 * used to look up the user's tool assignment for that pane position.
 */
export const PANE_TO_FOUR_SLOT: Record<string, FourPaneId> = {
  'pane-top-left': 'pane-top-left',
  'pane-top-right': 'pane-top-right',
  'pane-bottom-left': 'pane-bottom-left',
  'pane-bottom-right': 'pane-bottom-right',
  'pane-left': 'pane-top-left',
  'pane-right': 'pane-top-right',
  'pane-only': 'pane-top-left',
};

export const DEFAULT_PANE_ASSIGNMENTS: PaneAssignments = {
  'pane-top-left': 'codex',
  'pane-top-right': 'claude',
  'pane-bottom-left': 'agy',
  'pane-bottom-right': 'shell',
};

/** The pane defaults this install uses under what was saved: an AI-only
 *  install has no cmd pane (bottom right starts empty, its + menu asks). */
export function defaultPaneAssignments(): PaneAssignments {
  const out: PaneAssignments = {};
  for (const [id, t] of Object.entries(DEFAULT_PANE_ASSIGNMENTS) as [FourPaneId, Tool][]) {
    if (!isRetiredTool(t)) out[id] = t;
  }
  return out;
}

export const PANE_POSITION_LABELS: Record<FourPaneId, string> = {
  'pane-top-left': '왼쪽 위',
  'pane-top-right': '오른쪽 위',
  'pane-bottom-left': '왼쪽 아래',
  'pane-bottom-right': '오른쪽 아래',
};

export const MAX_CLOSED_TABS = 20;

/**
 * Install-command catalogue for the AI CLIs we support availability detection
 * for. Shown by ToolInstallModal when the user picks a tool that isn't on
 * PATH yet. Commands are best-effort — official upstream may have changed.
 * `url` is for users who prefer the vendor's instructions over a copy-paste.
 */
export interface ToolInstall {
  label: string;
  commands: Array<{ kind: 'powershell' | 'cmd' | 'npm'; line: string }>;
  /** Vendor docs / download page. Open via window.open in the modal. */
  url: string;
}

/** Node.js — prerequisite for every `npm install -g` above. */
export const NODE_INSTALL = {
  winget: 'winget install -e --id OpenJS.NodeJS.LTS',
  url: 'https://nodejs.org/ko/download',
} as const;

export const TOOL_INSTALL: Partial<Record<Tool, ToolInstall>> = {
  claude: {
    label: 'Claude Code',
    commands: [
      { kind: 'npm', line: 'npm install -g @anthropic-ai/claude-code' },
      // Official native installer — needs no Node.js/npm.
      { kind: 'powershell', line: 'irm https://claude.ai/install.ps1 | iex' },
    ],
    url: 'https://docs.claude.com/en/docs/claude-code/setup',
  },
  codex: {
    label: 'OpenAI Codex',
    commands: [
      { kind: 'npm', line: 'npm install -g @openai/codex' },
    ],
    url: 'https://github.com/openai/codex',
  },
  agy: {
    label: 'Google Antigravity',
    commands: [
      { kind: 'powershell', line: 'irm https://antigravity.google/cli/install.ps1 | iex' },
    ],
    url: 'https://antigravity.google/docs/getting-started?tab=cli',
  },
  opencode: {
    label: 'OpenCode',
    commands: [
      { kind: 'powershell', line: 'iwr -useb https://opencode.ai/install | iex' },
      { kind: 'npm', line: 'npm install -g opencode-ai' },
    ],
    url: 'https://opencode.ai',
  },
};

/** xterm.js scrollback buffer size — applied to each new terminal mount. */
export const DEFAULT_TERMINAL_SCROLLBACK = 1000;
