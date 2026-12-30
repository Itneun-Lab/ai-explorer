<script lang="ts">
  import ContextMenu from './ContextMenu.svelte';
  import ConfirmModal from './ConfirmModal.svelte';
  import InputModal from './InputModal.svelte';
  import ModelPickerModal from './ModelPickerModal.svelte';
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { tabNoteStore } from '../stores/tabNoteStore.svelte';
  import { tabInfoStore } from '../stores/tabInfoStore.svelte';
  import {
    changeModelMessage, changeTabModelWithNotice, closeTab, closeTabMessage, copyTabPath, discardTab, openTabFolder,
    removeTab, renameTab, restartTabMessage, restartTabWithNotice, RESTART_TAB_LABEL, suspendTab, suspendTabMessage,
    togglePin, wantsHandoffHint,
  } from '../tabActions';
  import { menuFailText, tabMenuItems, TAB_MENU_VARIANTS, type TabMenuAction, type TabMenuVariant } from '../tabMenu';
  import { sameModelChoice } from '../modelChoice';
  import type { TabModel } from '../../../../shared/tabModel';
  import type { SessionRow } from '../api/types';

  /**
   * A tab's right-click menu and the questions behind it (이름 변경, 탭 닫기,
   * 세션 닫기, 탭 다시 시작), for both screen styles. The items come from
   * tabMenuItems, the actions from tabActions; `variant` picks the screen's
   * order and habits (tabMenu.ts), the callbacks are what the screen does
   * after. Always mounted: the questions outlive the menu, which closes
   * itself the moment an item is chosen. The tab's ×, the tab list's × and
   * the ↻ button open the same questions through requestClose/requestRestart.
   * 이 CLI 기본모델 변경… is done here too (the 모델 고르기 창, the question for a
   * running tab, the restart on the new choice): both screens do it alike.
   */
  let { variant, menu, onMenuClose, onMenuEscape, dims, restarted, restartStopped, inGroup, onOther }: {
    variant: TabMenuVariant;
    /** The open menu: the tab and where it opens; null = closed. */
    menu: { sid: string; x: number; y: number } | null;
    onMenuClose: () => void;
    /** The menu was closed with Esc or its item clicked: give the keyboard back to the terminal
     *  (the right-click left it on the tab, so typing went nowhere). */
    onMenuEscape?: (() => void) | undefined;
    /** A tab's terminal size, for 탭 다시 시작. */
    dims: (sid: string) => { cols: number; rows: number };
    /** The restarted tab is up: show it. */
    restarted: (newId: string, oldId: string) => void;
    /** A restart failed after the old tab was stopped. */
    restartStopped?: ((oldId: string) => void) | undefined;
    /** 세로탭: does the tab sit in a group (offers 그룹에서 빼기)? */
    inGroup?: ((sid: string) => boolean) | undefined;
    /** Items only one screen has (그룹으로 이동…, 그룹에서 빼기): it does them
     *  and reports their failures. `at` is where the menu was opened. */
    onOther?: ((action: TabMenuAction, s: SessionRow, at: { x: number; y: number }) => void | Promise<void>) | undefined;
  } = $props();

  const spec = $derived(TAB_MENU_VARIANTS[variant]);
  const find = (sid: string): SessionRow | undefined => sessionsStore.sessions.find((s) => s.id === sid);

  const session = $derived(menu ? find(menu.sid) : undefined);
  const items = $derived(session ? tabMenuItems(session, variant, inGroup?.(session.id) ?? false) : []);

  // The tab went away with its menu open: the menu is gone from the screen, so
  // the screen must hear it too. Left open, the folded 세로탭 list stays out
  // for good (GroupRail.keepOpen waits for the menu to close).
  $effect(() => { if (menu && !session) onMenuClose(); });

  let renaming = $state<{ sid: string; initial: string } | null>(null);
  let confirmCloseSid = $state<string | null>(null);
  let confirmSuspendSid = $state<string | null>(null);
  let confirmRestartSid = $state<string | null>(null);
  /** 이 CLI 기본모델 변경: the tab whose 모델 고르기 창 is open, and — for a running
   *  tab — the choice waiting for the answer to the restart question. */
  let pickModelSid = $state<string | null>(null);
  let confirmModel = $state<{ sid: string; tm: TabModel } | null>(null);

  /** Run an action that throws; report its failure. */
  async function run(what: string, direct: boolean, action: () => Promise<void>): Promise<void> {
    try { await action(); }
    catch (err) { toastStore.show(menuFailText(variant, what, err, direct)); }
  }

  /** 탭 닫기: a tab with no process goes at once, a running one is asked
   *  about first. Also the tab's × and the tab list's ×. */
  export function requestClose(s: SessionRow): void {
    if (s.status === 'orphaned') {
      void run('탭 제거', false, () => (spec.discardMovesActive ? discardTab(s) : removeTab(s)));
      return;
    }
    confirmCloseSid = s.id;
  }

  /** 탭 다시 시작's question — only for a running tab. The tab bar's ↻. */
  export function requestRestart(sid: string): void {
    const s = find(sid);
    if (!s || s.status !== 'running') return;
    confirmRestartSid = sid;
  }

  async function onSelect(action: TabMenuAction): Promise<void> {
    const m = menu;
    const s = m ? find(m.sid) : undefined;
    if (!m || !s) return;
    switch (action) {
      case 'rename': renaming = { sid: s.id, initial: spec.nameOf(s) }; break;
      case 'note': tabNoteStore.open(s.id); break;
      case 'info': tabInfoStore.open(s.id); break;
      case 'model': pickModelSid = s.id; break;
      case 'open-folder': await run('폴더 열기', true, () => openTabFolder(s.id)); break;
      case 'copy-path': await run('경로 복사', true, () => copyTabPath(s)); break;
      case 'pin': case 'unpin': await togglePin(s); break;
      case 'restart': requestRestart(s.id); break;
      case 'suspend':
        // Claude·Codex: ask first, with the 인계 메모 hint.
        if (wantsHandoffHint(s)) confirmSuspendSid = s.id;
        else await run('세션 닫기', true, () => suspendTab(s));
        break;
      case 'close': requestClose(s); break;
      default: await onOther?.(action, s, { x: m.x, y: m.y });
    }
  }

  const confirmClose = $derived(confirmCloseSid ? find(confirmCloseSid) : undefined);
  const confirmSuspend = $derived(confirmSuspendSid ? find(confirmSuspendSid) : undefined);
  const confirmRestart = $derived(confirmRestartSid ? find(confirmRestartSid) : undefined);
  const pickModelTab = $derived(pickModelSid ? find(pickModelSid) : undefined);
  const confirmModelTab = $derived(confirmModel ? find(confirmModel.sid) : undefined);

  const modelOf = (s: SessionRow): TabModel => ({ model: s.model ?? null, effort: s.effort ?? null });

  /** The 모델 고르기 창's 적용: nothing changed = nothing to do; a running
   *  tab is asked first (it is restarted), one with no process is not. */
  function applyModel(s: SessionRow, tm: TabModel): void {
    pickModelSid = null;
    if (sameModelChoice(modelOf(s), tm)) return;
    if (s.status === 'running') confirmModel = { sid: s.id, tm };
    else void performModelChange(s.id, tm);
  }

  function performModelChange(sid: string, tm: TabModel): Promise<void> {
    return changeTabModelWithNotice(sid, tm, {
      dims: () => dims(sid),
      started: (newId) => restarted(newId, sid),
      stopped: restartStopped ? () => restartStopped(sid) : undefined,
      refreshWhenRefused: spec.restartRefreshesWhenRefused,
    });
  }

  function performRestart(sid: string): Promise<void> {
    return restartTabWithNotice(sid, {
      dims: () => dims(sid),
      started: (newId) => restarted(newId, sid),
      stopped: restartStopped ? () => restartStopped(sid) : undefined,
      recheckRunning: spec.restartRechecksRunning,
      refreshWhenRefused: spec.restartRefreshesWhenRefused,
    });
  }
</script>

{#if menu && items.length > 0}
  <ContextMenu x={menu.x} y={menu.y} {items} onSelect={(a) => void onSelect(a as TabMenuAction)} onClose={onMenuClose} onKeyboardBack={onMenuEscape} />
{/if}

{#if renaming}
  <InputModal
    title="탭 이름 변경"
    initial={renaming.initial}
    onConfirm={async (v) => {
      const sid = renaming?.sid;
      renaming = null;
      if (sid) await renameTab(sid, v);
    }}
    onCancel={() => (renaming = null)}
  />
{/if}

{#if confirmClose}
  <ConfirmModal
    title="탭 종료"
    message={closeTabMessage(confirmClose)}
    confirmLabel="종료"
    cancelLabel="취소"
    onConfirm={async () => {
      // Look the tab up BEFORE clearing the dialog: `confirmClose` above is
      // derived from confirmCloseSid — after the reset it is gone.
      const target = confirmClose;
      confirmCloseSid = null;
      if (target) await run('탭 닫기', false, () => closeTab(target));
    }}
    onCancel={() => (confirmCloseSid = null)}
  />
{/if}

{#if confirmSuspend}
  <ConfirmModal
    title="세션 닫기"
    message={suspendTabMessage(confirmSuspend)}
    confirmLabel="세션 닫기"
    onConfirm={async () => {
      const target = confirmSuspend;
      confirmSuspendSid = null;
      if (target) await run('세션 닫기', false, () => suspendTab(target));
    }}
    onCancel={() => (confirmSuspendSid = null)}
  />
{/if}

{#if pickModelTab}
  {@const s = pickModelTab}
  <ModelPickerModal
    tool={s.tool}
    current={modelOf(s)}
    mode="change"
    running={s.status === 'running'}
    onApply={(tm) => applyModel(s, tm)}
    onClose={() => (pickModelSid = null)}
  />
{/if}

{#if confirmModel && confirmModelTab}
  <ConfirmModal
    title="이 CLI 기본모델 변경"
    message={changeModelMessage(confirmModelTab, confirmModel.tm)}
    confirmLabel="다시 시작"
    cancelLabel="취소"
    onConfirm={async () => {
      // Read the choice BEFORE clearing the dialog (it is what the dialog shows).
      const asked = confirmModel;
      confirmModel = null;
      if (asked) await performModelChange(asked.sid, asked.tm);
    }}
    onCancel={() => (confirmModel = null)}
  />
{/if}

{#if confirmRestart}
  <ConfirmModal
    title={RESTART_TAB_LABEL}
    message={restartTabMessage(confirmRestart)}
    confirmLabel="다시 시작"
    cancelLabel="취소"
    onConfirm={async () => {
      const sid = confirmRestartSid;
      confirmRestartSid = null;
      if (sid) await performRestart(sid);
    }}
    onCancel={() => (confirmRestartSid = null)}
  />
{/if}
