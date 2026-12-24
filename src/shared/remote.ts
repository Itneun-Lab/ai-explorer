/**
 * What the remote web server (daemon remote/) and the phone's page
 * (src/remote-client) say to each other. Types only: the two share no
 * running code.
 */

/** background: claude's reply ended, but what it started still runs. */
export type RemoteTabState = 'working' | 'background' | 'done' | 'input' | 'idle' | 'starting' | 'standby' | 'closed' | 'exited';

export interface RemoteTab {
  id: string;
  name: string;
  tool: string;
  /** claude·codex: instructions and keys possible (when allowed). */
  ai: boolean;
  group: { id: string; name: string } | null;
  state: RemoteTabState;
  canInstruct: boolean;
  /** 1·2·3·Enter. */
  canKeys: boolean;
  /** Esc: also while the tab works, to stop that work. */
  canEsc: boolean;
  /** Why not (shown on the phone), or null. */
  reason: string | null;
  /** Epoch ms of the tab's latest work: when it started (working) or when it
   *  stopped (done, input, idle after a short run). null: no work seen yet
   *  (also after an app restart: the tracker is memory only). */
  workAt: number | null;
}

export type RemoteKey = '1' | '2' | '3' | 'enter' | 'esc';

/** Messages of `GET /api/tabs/:id/screen` (server → client only). */
export type ScreenMsg =
  | { t: 'size'; cols: number; rows: number }
  | { t: 'data'; d: string }
  /** The past screen is sent; live output follows. */
  | { t: 'ready' }
  /** The tab ended, went to standby or was replaced: fetch the list again. */
  | { t: 'ended' };

/** GET /api/me: this phone. */
export interface Me {
  id: string;
  name: string;
  push: boolean;
}
