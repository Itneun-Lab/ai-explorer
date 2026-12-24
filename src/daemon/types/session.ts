
import type {
  RestoreOffer as RestoreOfferDto, SessionRow as SessionRowDto, TabGroupDto,
} from '../../shared/api.js';
import type { Tool } from '../../shared/settings.js';
export type { SessionStatus, EventKind, SessionEvent } from '../../shared/api.js';
export type { Tool };

/** A tab's row: what the window gets, with every column present. */
export type SessionRow = Required<SessionRowDto>;

/** 세로탭 그룹 colours (names, not hex: the client maps them to its theme). */
export const GROUP_COLORS = ['green', 'blue', 'purple', 'pink', 'red', 'orange', 'yellow', 'gray'] as const;
export type GroupColor = (typeof GROUP_COLORS)[number];

/** 세로탭 그룹: one screen of 2 or 4 slots. */
export interface TabGroupRow extends Required<TabGroupDto> {
  color: GroupColor | null;
}

export interface NewSession {
  id: string;
  tool: Tool;
  cwd: string;
  command?: string | null;
  profile?: string | null;
  paneId?: string | null;
  tabLabel?: string | null;
  /** Folder holding this session's event log (`<dataPath>\\sessions` at
   *  creation). Kept out of SessionRow — only the daemon needs it. */
  logRoot?: string | null;
  groupId?: string | null;
  groupSlot?: number | null;
  /** The CLI conversation id the tab starts with, when the app knows it. */
  cliSessionId?: string | null;
  /** Place in the tab bar to take (a reopened tab keeps the old row's).
   *  Absent = after every other tab. */
  tabOrder?: number | null;
  /** The tab's model and effort (shared/tabModel.ts); absent = the CLI's default. */
  model?: string | null;
  effort?: string | null;
}

export interface PaneRow {
  paneId: string;
  tool: Tool | null;
  activeSessionId: string | null;
}

export type { HistoryEntry as HistoryRow } from '../../shared/api.js';

export type RestoreOffer = Omit<RestoreOfferDto, 'screenPreview'>;

/** Wall-clock function. Replaceable in tests for deterministic timestamps. */
export type Clock = () => number;

/** Inputs to PtyManager.spawn. The shell + argv are pre-resolved by shellResolver. */
export interface SpawnArgs {
  shell: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  env?: Record<string, string>;
  /** Run on node-pty's bundled ConPTY instead of the inbox one (see conpty.ts). */
  bundledConpty?: boolean;
  /** Pass `args` joined by spaces as the command line, unquoted (see
   *  ShellConfig.rawCommandLine in shellResolver.ts). */
  rawCommandLine?: boolean;
}
