<script lang="ts">
  import { onMount, onDestroy, tick, untrack } from 'svelte';
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { layoutStore, type PaneId } from '../stores/layoutStore.svelte';
  import { settingsStore } from '../stores/settingsStore.svelte';
  import { historyStore } from '../stores/historyStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { toolAvailabilityStore } from '../stores/toolAvailabilityStore.svelte';
  import { toolVersionsStore } from '../stores/toolVersionsStore.svelte';
  import { wsStore } from '../stores/wsStore.svelte';
  import { HttpClient } from '../api/httpClient';
  import { setWindowsBuild } from '../terminal/platformInfo';
  import { initFocusDebug } from '../diag/focusLog';
  import { TOOL_LABELS, type LayoutMode } from '../constants';

  import TitleBar from './TitleBar.svelte';
  import Workspace from './Workspace.svelte';
  import GroupsWorkspace from './GroupsWorkspace.svelte';
  import { groupsStore } from '../stores/groupsStore.svelte';
  import OnboardingWizard from './OnboardingWizard.svelte';
  import SettingsSidebar from './SettingsSidebar.svelte';
  import HelpModal from './HelpModal.svelte';
  import AboutModal from './AboutModal.svelte';
  import SessionMonitorPanel from './SessionMonitorPanel.svelte';
  import KeyboardShortcuts from './KeyboardShortcuts.svelte';
  import ConfirmModal from './ConfirmModal.svelte';
  import UpdateBanner from './UpdateBanner.svelte';
  import { appUpdateStore } from '../stores/appUpdateStore.svelte';
  import UsagePanel from './UsagePanel.svelte';
  import SchedulePanel from './SchedulePanel.svelte';
  import Toast from './Toast.svelte';
  import TabNoteModal from './TabNoteModal.svelte';
  import { tabNoteStore } from '../stores/tabNoteStore.svelte';
  import TabInfoModal from './TabInfoModal.svelte';
  import { tabInfoStore } from '../stores/tabInfoStore.svelte';
  import OpenLinkModal from './OpenLinkModal.svelte';
  import { linkPromptStore } from '../stores/linkPromptStore.svelte';
  import { storageStore } from '../stores/storageStore.svelte';
  import { backgroundStore } from '../stores/backgroundStore.svelte';
  import { contextStore } from '../stores/contextStore.svelte';
  import { standbyOfferStore } from '../stores/standbyOfferStore.svelte';
  import StandbyOfferCard from './StandbyOfferCard.svelte';
  import { initWorkDone, showScheduleNotice } from '../workDone';
  import { scheduleStore } from '../stores/scheduleStore.svelte';
  import { applyReplaced } from '../stores/replacedTab';
  import { joinNotices, noticeText } from '../scheduleFormat';
  import { pickRunningTabs } from '../startupTabs';
  import { frontTab, windowTitle } from '../windowTitle';
  import {
    autoRestoreGroupScreen, autoRestoreOrphans, handleLaunchArgs, type LaunchArgs,
  } from '../launchArgs';
  import { targetPaneFor } from '../layoutSwitch';
  let showSettings = $state(false);
  /** Setup guide reopened from Settings (first run uses settingsStore.firstRun). */
  let showOnboarding = $state(false);
  let showHelp = $state(false);
  let showAbout = $state(false);
  let showSessions = $state(false);
  /** config.json was restored from its backup at this start: the previous
   *  save, so the latest change — even the data folder — may be undone. The
   *  notice stays until 확인; seen once per window session (a reload in the
   *  same run doesn't bring it back, the next start reads a sound file). */
  const CONFIG_NOTICE_KEY = 'aie.configRestoredSeen';
  let configNoticeSeen = $state(sessionStorage.getItem(CONFIG_NOTICE_KEY) === '1');
  function dismissConfigNotice(): void {
    configNoticeSeen = true;
    try { sessionStorage.setItem(CONFIG_NOTICE_KEY, '1'); } catch { /* notice only */ }
  }
  /** CLI 상태 신호 is on but aie-signal.exe is gone (an antivirus may have
   *  quarantined it): tabs quietly fell back to reading the screen. Told once
   *  per window session, like the notice above. */
  const SIGNALS_NOTICE_KEY = 'aie.cliSignalsMissingSeen';
  let signalsNoticeSeen = $state(sessionStorage.getItem(SIGNALS_NOTICE_KEY) === '1');
  function dismissSignalsNotice(): void {
    signalsNoticeSeen = true;
    try { sessionStorage.setItem(SIGNALS_NOTICE_KEY, '1'); } catch { /* notice only */ }
  }
  /** The startup update now works for these npm CLIs (installed under a
   *  non-ASCII folder, missed before 3.5.40). The daemon leaves them alone
   *  until this is answered; the answer is saved, so it is asked once. */
  let cliNoticeBusy = $state(false);
  const cliNoticeTools = $derived(
    (settingsStore.cliUpdateNotice?.tools ?? [])
      .map((t) => (TOOL_LABELS as Record<string, string>)[t] ?? t)
      .join(', '),
  );
  async function answerCliUpdateNotice(on: boolean): Promise<void> {
    if (cliNoticeBusy) return;
    cliNoticeBusy = true;
    try {
      await settingsStore.update({ autoUpdateCli: on, cliUpdateNoticeSeen: true });
      toastStore.show(on
        ? '다음 시작부터 CLI를 자동으로 업데이트합니다'
        : 'CLI 자동 업데이트를 껐습니다. 설정 › CLI 버전에서 다시 켤 수 있습니다');
    } catch (err) {
      toastStore.show(`저장하지 못했습니다: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      cliNoticeBusy = false;
    }
  }
  /** 유휴 탭 자동 종료 was on before it closed Claude·Codex tabs by their work
   *  (3.5.47), or before it could close tabs on screen too (3.5.56): say once what changed and ask
   *  about tabs on screen. The answer is saved; until then they are left
   *  alone. Turning the setting on yourself counts. */
  let standbyNoticeBusy = $state(false);
  /** Height of the notice banners under the title bar (0 with none): the
   *  세션 닫기 제안 card sits below them, off their buttons. */
  let bannersHeight = $state(0);
  async function answerStandbyNotice(answer: 'visible' | 'hidden' | 'off'): Promise<void> {
    if (standbyNoticeBusy) return;
    standbyNoticeBusy = true;
    try {
      const seen = { standbyNoticeSeen: true, standbyVisibleNoticeSeen: true };
      await settingsStore.update(answer === 'off' ? { idleSuspendEnabled: false, ...seen }
        : { idleSuspendVisible: answer === 'visible', ...seen });
      if (answer === 'off') toastStore.show('유휴 탭 자동 종료를 껐습니다. 설정 › 터미널에서 다시 켤 수 있습니다');
      if (answer === 'hidden') toastStore.show('보고 있는 탭은 닫지 않습니다. 설정 › 터미널에서 바꿀 수 있습니다');
      if (answer === 'visible') toastStore.show('보고 있는 탭도 세션을 닫습니다. 설정 › 터미널에서 바꿀 수 있습니다');
    } catch (err) {
      toastStore.show(`저장하지 못했습니다: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      standbyNoticeBusy = false;
    }
  }
  /** Stays true until settings + layout + sessions are all applied — gates
   *  the workspace render so we never flash the default 4-pane layout. */
  let initializing = $state(true);
  /** The tab each pane showed when the app last closed (pane id → session
   *  id), read at start-up for auto-restore. */
  let shownAtQuit: ReadonlyMap<string, string> = new Map();

  // 사용량, 실행 중인 세션 and 예약 작업 open in the same spot under the
  // title bar: one at a time.
  let showUsage = $state(false);
  let showSchedules = $state(false);
  $effect(() => { scheduleStore.panelOpen = showSchedules; });
  // Electron gives the window the page's title.
  const title = $derived(windowTitle(frontTab()));
  $effect(() => { document.title = title; });
  function openSchedules(): void {
    showSchedules = true;
    showUsage = false;
    showSessions = false;
  }
  /** Notices kept while no client was connected arrive at once, before the
   *  settings (작업 완료 알림 on/off) are read: held until then. */
  let heldNotices: string[] | null = [];
  function scheduleNotice(text: string): void {
    if (heldNotices) heldNotices.push(text);
    else showScheduleNotice(text, openSchedules);
  }
  function releaseNotices(): void {
    const held = heldNotices ?? [];
    heldNotices = null;
    if (held.length > 0) showScheduleNotice(joinNotices(held), openSchedules);
  }

  function activeSessionCount(): number {
    return sessionsStore.sessions.filter((s) => s.status === 'running').length;
  }

  function onBeforeUnload(e: BeforeUnloadEvent): void {
    if (activeSessionCount() === 0) return;
    e.preventDefault();
    // Modern browsers ignore the returnValue text and show their own generic prompt,
    // but the assignment is what triggers the prompt at all.
    e.returnValue = '';
  }

  /** Cross-client session sync: daemon broadcasts `sessions-changed` after
   *  any SessionManager mutation (whoever triggered it). Refetch so a tab
   *  added in Electron shows up in this web view and vice versa. */
  let unsubSessionsBroadcast: (() => void) | null = null;
  /** 작업 중 / 완료 marks and notifications (see workDone.ts). */
  let stopWorkDone: (() => void) | null = null;
  let stopComposition: (() => void) | null = null;

  onMount(async () => {
    initFocusDebug();
    window.addEventListener('beforeunload', onBeforeUnload);
    void appUpdateStore.connect((v) => toastStore.show(`${v} 버전으로 업데이트했습니다`, 8000)).then((off) => { stopAppUpdate = off; });
    unsubSessionsBroadcast = wsStore.client().onGlobal((msg) => {
      if (msg.t === 'sessions-changed') void sessionsStore.refresh();
      else if (msg.t === 'storage') storageStore.set(msg);
      else if (msg.t === 'background') backgroundStore.apply(msg);
      else if (msg.t === 'context') contextStore.apply(msg);
      else if (msg.t === 'standby-offers') standbyOfferStore.apply(msg);
      else if (msg.t === 'schedules-changed') scheduleStore.changed();
      // A tab a schedule reopened: keep it where the old one was on screen.
      else if (msg.t === 'session-replaced') {
        standbyOfferStore.replaced(msg.oldId, msg.newId);
        void applyReplaced(msg.oldId, msg.newId).catch(() => { /* next refresh */ });
      }
      // "Added" too: the AI in a tab may add one the user didn't ask for, and
      // its answer can scroll by unseen — the notification is how they learn of it.
      else if (msg.t === 'schedule-notice') scheduleNotice(noticeText(msg));
    });
    // Same tick as the stream's first use, so the list sent on connect lands.
    stopWorkDone = initWorkDone((h) => wsStore.client().onGlobal(h), openSchedules);
    // 세션 닫기 제안: 세션 닫기 waits while a 한글 syllable is being composed.
    stopComposition = standbyOfferStore.watchComposition();
    void scheduleStore.load();
    // Fire-and-forget, before settingsStore.load() — needed by TerminalInstance
    // (xterm's windowsPty option) as soon as the first terminal mounts, and
    // firing it unconditionally here (not inside the firstRun branch below)
    // means it's in flight regardless of which startup path runs.
    new HttpClient().health()
      .then((h) => setWindowsBuild(h.windowsBuild))
      .catch(() => { /* best-effort — terminals just skip the compensation */ });
    try {
      await settingsStore.load();
      if (!settingsStore.firstRun) {
        // Apply layout BEFORE the workspace ever renders — otherwise the
        // default 'four' mode briefly flashes before setMode runs.
        if (settingsStore.layoutMode) layoutStore.setMode(settingsStore.layoutMode as LayoutMode);
        // sessionsStore.refresh() pulls running + orphaned. Running sessions
        // get activated immediately. Orphans (from a previous daemon graceful
        // shutdown) are auto-restored below — one per pane, sequentially.
        await Promise.all([
          sessionsStore.refresh(),
          // Read before anything sets a pane's active tab (that overwrites it).
          new HttpClient().paneActives()
            .then((m) => { shownAtQuit = m; })
            .catch(() => { /* no record: auto-restore opens nothing */ }),
          historyStore.load(),
          toolAvailabilityStore.load(),
          // 세로탭 그룹 state is loaded whatever the screen style, so switching
          // to it in Settings shows the groups at once.
          groupsStore.load().catch(() => { /* transient — the rail starts empty */ }),
        ]);
        // A pane shows the running tab it showed last (a reload, a second
        // window); one whose last tab is closed waits for auto-restore below.
        const restoring = settingsStore.autoRestore && settingsStore.screenStyle !== 'groups';
        for (const [pane, id] of pickRunningTabs(sessionsStore.sessions, shownAtQuit, restoring)) {
          if (layoutStore.getActive(pane as PaneId) === null) layoutStore.setActive(pane as PaneId, id);
        }
        // Detached startup version check — must NOT block first paint (npm
        // registry round-trip can take seconds). Fire-and-forget.
        void toolVersionsStore.load().then(() => {
          const updatable = toolVersionsStore.updatable();
          if (updatable.length > 0) {
            const list = updatable.map((v) => `${v.tool} ${v.latest}`).join(', ');
            toastStore.show(`CLI 업데이트 가능: ${list}`);
          }
        }).catch(() => { /* startup version check is best-effort */ });
      }
    } catch (err) {
      toastStore.show(`초기 로드 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      initializing = false;
      releaseNotices();
    }
    // Now that the workspace has rendered, pane elements exist in the DOM and
    // we can measure them. Wait one tick, then auto-restore the most-recent
    // orphan in each empty pane so the user lands back on their previously
    // focused tabs without having to click each one.
    if (!settingsStore.firstRun && settingsStore.autoRestore) {
      await tick();
      if (settingsStore.screenStyle === 'groups') await autoRestoreGroupScreen();
      else await autoRestoreOrphans(shownAtQuit);
    }

    // Wire the Electron host bridge AFTER auto-restore so init-args spawned
    // tabs sit on top of the restored layout, not under it. External-browser
    // viewers (no aiExplorerHost) silently skip this entire block.
    const host = (window as unknown as { aiExplorerHost?: AiExplorerHost }).aiExplorerHost;
    if (host?.onInitArgs && host.markReady) {
      unsubInitArgs = host.onInitArgs((args) => { void handleLaunchArgs(args); });
      // Flush any args main was holding for us (initial process.argv + any
      // second-instance command lines fired before we mounted).
      host.markReady();
    }
  });

  // ─── Electron host: right-click "AI Explorer → <tool>" ────────────────
  // Launch args arrive through the singleInstance bridge; handling them and
  // the start-up auto-restore live in launchArgs.ts.

  interface AiExplorerHost {
    onInitArgs?: (cb: (args: LaunchArgs) => void) => () => void;
    markReady?: () => void;
  }
  let unsubInitArgs: (() => void) | null = null;

  /** Back from 세로탭 그룹 to 영역별 탭: tabs opened or restored meanwhile
   *  were never made their pane's active tab, so each pane would show
   *  "위에서 탭을 고르거나…". Give every pane a live active tab again. */
  function seedPaneActives(): void {
    for (const p of layoutStore.panes()) {
      // Running tabs only: a closed tab is not picked for the user; no active
      // shows the usual "pick a tab" prompt and the faded tab restores on click.
      const running = sessionsStore.sessions.filter((s) => s.paneId === p && s.status === 'running');
      const cur = layoutStore.getActive(p);
      if (cur && running.some((s) => s.id === cur)) continue;
      layoutStore.setActive(p, running[0]?.id ?? null);
    }
  }
  let lastScreenStyle = settingsStore.screenStyle;
  $effect(() => {
    const style = settingsStore.screenStyle;
    if (style === 'panes' && lastScreenStyle === 'groups') untrack(seedPaneActives);
    lastScreenStyle = style;
  });

  async function onFirstRunComplete(): Promise<void> {
    await Promise.all([sessionsStore.refresh(), historyStore.load(), toolAvailabilityStore.load()]);
    if (settingsStore.layoutMode) layoutStore.setMode(settingsStore.layoutMode as LayoutMode);
  }

  async function onLayoutChange(mode: LayoutMode): Promise<void> {
    if (mode === layoutStore.mode) return;

    // Re-home tabs from disappearing panes to surviving ones.
    for (const s of [...sessionsStore.sessions]) {
      if (!s.paneId) continue;
      const target = targetPaneFor(s.paneId, mode);
      if (target && target !== s.paneId) {
        try { await sessionsStore.movePane(s.id, target); }
        catch (err) { toastStore.show(`탭 이동 실패: ${err instanceof Error ? err.message : String(err)}`); }
      }
    }

    layoutStore.setMode(mode);
    await settingsStore.update({ layoutMode: mode });

    // Seed active sessions on new panes that have no active tab yet.
    for (const p of layoutStore.panes()) {
      if (layoutStore.getActive(p) === null) {
        const cand = sessionsStore.sessions.find((s) => s.paneId === p);
        if (cand) layoutStore.setActive(p, cand.id);
      }
    }
  }

  let stopAppUpdate: (() => void) | null = null;
  onDestroy(() => {
    window.removeEventListener('beforeunload', onBeforeUnload);
    stopAppUpdate?.();
    unsubInitArgs?.();
    unsubSessionsBroadcast?.();
    unsubSessionsBroadcast = null;
    stopWorkDone?.();
    stopWorkDone = null;
    stopComposition?.();
    stopComposition = null;
  });
</script>

<TitleBar
  onHelp={() => (showHelp = true)}
  onSettings={() => (showSettings = true)}
  onUsage={() => { showUsage = !showUsage; if (showUsage) { showSessions = false; showSchedules = false; } }}
  usageOpen={showUsage}
  onAbout={() => (showAbout = true)}
  onSessions={() => { showSessions = !showSessions; if (showSessions) { showUsage = false; showSchedules = false; } }}
  sessionsOpen={showSessions}
  onSchedules={() => { if (showSchedules) showSchedules = false; else openSchedules(); }}
  schedulesOpen={showSchedules}
  schedulesOn={scheduleStore.anyEnabled}
/>

<div class="banners" bind:clientHeight={bannersHeight}>
{#if !storageStore.ok}
  <div class="storage-banner" role="alert">
    <strong>데이터 폴더에 접근할 수 없습니다</strong>
    <span class="storage-path">{storageStore.path}</span>
    <span>— 드라이브 연결 상태를 확인하세요. 복구될 때까지 새 탭을 열 수 없습니다.</span>
  </div>
{:else if storageStore.logError}
  <div class="storage-banner" role="alert">
    <strong>탭 기록을 저장하지 못하고 있습니다</strong>
    <span class="storage-path">{storageStore.path}</span>
    <span>— {storageStore.logError === 'ENOSPC' ? '디스크 공간이 부족합니다.' : `파일에 쓸 수 없습니다(${storageStore.logError}).`} 탭은 계속 쓸 수 있지만, 저장되지 않은 출력은 앱을 다시 켜면 보이지 않습니다.</span>
  </div>
{/if}

{#if settingsStore.configRestored && !configNoticeSeen}
  <div class="storage-banner config-banner" role="alert">
    <strong>설정 파일이 손상되어 직전에 저장된 사본으로 복구했습니다</strong>
    <span>최근에 바꾼 설정이 되돌아갔을 수 있습니다. 설정에서 확인하세요. 지금 데이터 폴더:</span>
    <span class="storage-path">{settingsStore.dataPath}</span>
    {#if settingsStore.configRestored.keptAs}
      <span>· 손상된 파일은</span>
      <span class="storage-path">{settingsStore.configRestored.keptAs}</span>
      <span>로 보관했습니다.</span>
    {/if}
    <button type="button" class="banner-ok" onclick={dismissConfigNotice}>확인</button>
  </div>
{/if}

{#if settingsStore.cliSignalsMissing && settingsStore.cliSignals && !signalsNoticeSeen}
  <div class="storage-banner config-banner" role="alert" data-testid="cli-signals-missing-banner">
    <strong>CLI 상태 신호가 동작하지 않습니다</strong>
    <span>
      신호를 전달하는 프로그램(aie-signal.exe)이 없어, 작업 완료 표시를 화면 글자로 짐작하고 있습니다. 백신 프로그램이
      격리했을 수 있습니다. 백신의 격리 목록에서 복원하거나 앱을 다시 설치하세요.
    </span>
    <button type="button" class="banner-ok" onclick={dismissSignalsNotice}>확인</button>
  </div>
{/if}

{#if settingsStore.cliUpdateNotice}
  <div class="storage-banner config-banner" role="alert">
    <strong>시작 시 CLI 자동 업데이트를 켜 둘지 정해 주세요</strong>
    <span>
      {cliNoticeTools}의 설치 경로에 한글(영문이 아닌 글자)이 있어, 이전 버전에서는 해당 CLI의 업데이트 버튼과
      시작 시 자동 업데이트가 동작하지 않았습니다. 이번 버전부터 둘 다 동작합니다. 정하기 전까지는 앱을 시작할 때
      해당 CLI를 업데이트하지 않습니다. 나중에 설정 › CLI 버전에서 바꿀 수 있습니다.
    </span>
    <span class="banner-actions">
      <button type="button" class="banner-ok" disabled={cliNoticeBusy} onclick={() => answerCliUpdateNotice(true)}>켜 두기</button>
      <button type="button" class="banner-ok" disabled={cliNoticeBusy} onclick={() => answerCliUpdateNotice(false)}>끄기</button>
    </span>
  </div>
{/if}

{#if settingsStore.standbyNoticeDue}
  <div class="storage-banner config-banner" role="alert">
    <strong>유휴 탭 자동 종료: 보고 있는 Claude·Codex 탭도 세션을 닫을까요?</strong>
    <span>
      Claude·Codex 탭은 그 탭의 대화를 알고 있으면, 작업을 마치고 {settingsStore.idleSuspendMinutes}분이 지난 뒤
      <b>세션을 닫습니다</b>. CLI를 끝내 메모리를 비우고, 탭은 마지막 화면을 흐리게 보이며, 키를 누르면 그 대화로 이어서
      다시 엽니다. 작업 중이거나 승인·선택을 기다리는 탭, 작업이 띄운 프로세스가 남아 있는 탭, 마지막 입력 뒤
      {settingsStore.idleSuspendMinutes}분이 지나지 않은 탭은 그대로 둡니다. 닫힌 탭은 앱을 다시 켜도 자동으로 열지
      않습니다. 이제 화면에 보이는 탭도 닫을 수 있습니다. 고르기 전까지는 보이는 탭은 그대로 둡니다.
      그 밖의 탭은 예전처럼 가려진 채 출력 없이 {settingsStore.idleSuspendMinutes}분이 지나면 종료합니다.
      설정 › 터미널에서 바꿀 수 있습니다.
    </span>
    <span class="banner-actions">
      <button type="button" class="banner-ok" disabled={standbyNoticeBusy} onclick={() => answerStandbyNotice('visible')}>보이는 탭도 닫기</button>
      <button type="button" class="banner-ok" disabled={standbyNoticeBusy} onclick={() => answerStandbyNotice('hidden')}>보이는 탭은 제외</button>
      <button type="button" class="banner-ok" disabled={standbyNoticeBusy} onclick={() => answerStandbyNotice('off')}>자동 종료 끄기</button>
    </span>
  </div>
{/if}

<UpdateBanner />
</div>

{#if initializing}
  <div class="init-loading" role="status" aria-live="polite">
    <span class="spinner" aria-hidden="true"></span>
    <span class="loading-text">세션 불러오는 중…</span>
  </div>
{:else if settingsStore.firstRun}
  <OnboardingWizard mode="first" onComplete={onFirstRunComplete} />
{:else}
  <div class="content-area">
    {#if settingsStore.screenStyle === 'groups'}
      <GroupsWorkspace />
    {:else}
      <Workspace />
    {/if}
  </div>
  {#if showUsage}<UsagePanel onClose={() => (showUsage = false)} />{/if}
  {#if showSessions}<SessionMonitorPanel onClose={() => (showSessions = false)} />{/if}
  {#if showSchedules}<SchedulePanel onClose={() => (showSchedules = false)} />{/if}
  <StandbyOfferCard top={40 + bannersHeight} />

  <KeyboardShortcuts />
  {#if showSettings}
    <SettingsSidebar
      onClose={() => (showSettings = false)}
      onLayoutChange={onLayoutChange}
      onOpenOnboarding={() => { showSettings = false; showOnboarding = true; }}
    />
  {/if}
  {#if showOnboarding}
    <!-- Reopened from Settings — an overlay over the live workspace, which
         stays mounted (no tab remount / replay). -->
    <OnboardingWizard
      mode="revisit"
      onComplete={() => { showOnboarding = false; toastStore.show('설정 적용됨'); }}
      onClose={() => (showOnboarding = false)}
      {onLayoutChange}
    />
  {/if}
  {#if showHelp}<HelpModal onClose={() => (showHelp = false)} />{/if}
  {#if showAbout}<AboutModal onClose={() => (showAbout = false)} />{/if}
  {#if tabNoteStore.sid}{#key tabNoteStore.sid}<TabNoteModal />{/key}{/if}
  {#if tabInfoStore.sid}{#key tabInfoStore.sid}<TabInfoModal />{/key}{/if}
  {#if linkPromptStore.pending}{#key linkPromptStore.pending}<OpenLinkModal />{/key}{/if}
{/if}

<Toast />

<style>
  .content-area {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
  }
  /* Workspace renders one of these as its top-level div; it fills the
     wrapper. min-* keeps overflow:auto from kicking in early. */
  .content-area > :global(.four),
  .content-area > :global(.two),
  .content-area > :global(.single),
  .content-area > :global(.solo) {
    flex: 1;
    min-height: 0;
    min-width: 0;
  }

  /* Holds the notice banners so their height can be measured; lays out like
     before (a non-shrinking block in #app's column). */
  .banners { flex: none; }
  .storage-banner {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px;
    padding: 6px 12px;
    background: #5a1d1d;
    border-bottom: 1px solid #be1100;
    color: #f2c9c9;
    font-size: 0.82rem;
  }
  .storage-banner strong { color: #fff; }
  .config-banner { background: #4a3b12; border-bottom-color: #b8860b; color: #f2e3bf; }
  .banner-ok {
    margin-left: auto;
    padding: 1px 10px;
    background: transparent;
    border: 1px solid currentColor;
    border-radius: 3px;
    color: inherit;
    cursor: pointer;
  }
  .banner-actions { margin-left: auto; display: inline-flex; gap: 6px; }
  .banner-actions .banner-ok { margin-left: 0; }
  .storage-path { font-family: Consolas, monospace; }
  .init-loading {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 12px;
    background: #1e1e1e;
    color: #888;
    font-size: 0.88rem;
  }
  .spinner {
    width: 16px; height: 16px;
    border: 2px solid #333;
    border-top-color: #4080ff;
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
    display: inline-block;
  }
  @keyframes spin {
    to { transform: rotate(360deg); }
  }
  .loading-text { letter-spacing: 0.3px; }
</style>
