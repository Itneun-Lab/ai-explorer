<script lang="ts">
  import { settingsStore, visibleStandbyToSend } from '../stores/settingsStore.svelte';
  import { SETTINGS, clampSetting } from '../../../../shared/settings';
  import { layoutStore } from '../stores/layoutStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import { HttpClient } from '../api/httpClient';
  import {
    FOUR_PANE_IDS,
    PANE_POSITION_LABELS, SUPPORTED_TOOLS, TOOL_COLORS, TOOL_LABELS,
    offeredTools,
    type LayoutMode, type FourPaneId, type PaneAssignments,
  } from '../constants';
  import type { CliOptionTool, IdleSuspendMode, PaneMode, ScreenStyle, TabStyle, Tool } from '../api/types';
  import {
    buildCliOptions, cliOptionTabs, findBadExtraArgs, seedCliOptions, type LocalCliOptions,
  } from '../cliOptions';
  import { DEFAULT_TERMINAL_FONT_FAMILY } from '../terminal/appearance';
  import FolderPickerModal from './FolderPickerModal.svelte';
  import ProjectFoldersPanel from './ProjectFoldersPanel.svelte';
  import ConfirmModal from './ConfirmModal.svelte';
  import DataPathChangeConfirm from './DataPathChangeConfirm.svelte';
  import { hasDuplicatePane, samePath, screenValuesToSave } from '../onboarding';
  import AgentRulesPanel from './AgentRulesPanel.svelte';
  import SkillsPanel from './SkillsPanel.svelte';
  import RemoteWebPanel from './RemoteWebPanel.svelte';
  import CliVersionPanel from './CliVersionPanel.svelte';
  import CliOptionsPanel from './CliOptionsPanel.svelte';
  import TerminalSettingsPanel from './TerminalSettingsPanel.svelte';

  let { onClose, onLayoutChange, onOpenOnboarding }: {
    onClose: () => void;
    onLayoutChange: (mode: LayoutMode) => Promise<void> | void;
    /** Reopen the first-run setup guide (closes Settings). */
    onOpenOnboarding?: () => void;
  } = $props();

  const client = new HttpClient();

  // ─── Left nav sections ───────────────────────────────────────────────────
  type SectionId = 'general' | 'pane' | 'cli' | 'clisettings' | 'rules' | 'skills' | 'remote' | 'terminal' | 'folders';
  let activeSection = $state<SectionId>('general');

  const NAV_ITEMS: { id: SectionId; label: string }[] = [
    { id: 'general',  label: '일반' },
    { id: 'pane',     label: '화면' },
    { id: 'cli',      label: 'CLI 버전' },
    { id: 'clisettings', label: 'CLI 설정' },
    { id: 'rules',    label: '공통 지침' },
    { id: 'skills',   label: '스킬' },
    { id: 'remote',   label: '원격 웹' },
    { id: 'terminal', label: '터미널' },
    { id: 'folders',  label: '프로젝트 폴더' },
  ];

  // ─── Local edit state — nothing commits to settingsStore until "저장" ────
  let localLayout = $state<LayoutMode>((settingsStore.layoutMode ?? layoutStore.mode) as LayoutMode);
  let localAssignments = $state<PaneAssignments>({ ...settingsStore.paneAssignments });
  let localPaneMode = $state<PaneMode>(settingsStore.paneMode);
  let localTabStyle = $state<TabStyle>(settingsStore.tabStyle);
  let localScreenStyle = $state<ScreenStyle>(settingsStore.screenStyle);
  let localDataPath = $state(settingsStore.dataPath ?? '');
  // ─── CLI 설정 (per-CLI launch options) — see ../cliOptions ─────────────
  const seededCliOptions: LocalCliOptions = seedCliOptions(settingsStore.cliOptions, settingsStore.yoloMode);
  let localCliOptions = $state<LocalCliOptions>(seededCliOptions);
  /** CLI 상태 신호 사용: the CLIs report their own state (not per CLI). */
  let localCliSignals = $state<boolean>(settingsStore.cliSignals);
  /** Option tabs shown, decided once from what was loaded. */
  const CLI_OPTION_TABS: readonly CliOptionTool[] = cliOptionTabs(seededCliOptions);
  /** Which CLI's options are shown in the CLI 설정 inner tab strip. */
  let cliTab = $state<CliOptionTool>('claude');
  let localLineHeight = $state<number>(settingsStore.terminalLineHeight);
  let localFontFamily = $state<string>(settingsStore.terminalFontFamily);
  let localCursorBlink = $state<boolean>(settingsStore.cursorBlink);
  let localWorkDoneNotify = $state<boolean>(settingsStore.workDoneNotify);
  let localIdleSuspendEnabled = $state<boolean>(settingsStore.idleSuspendEnabled);
  /** 보고 있는 탭도 닫기: sent only when changed from what was shown, so an
   *  unrelated 적용 never answers its notice (as autoUpdateCli). */
  let shownIdleSuspendVisible = $state<boolean>(settingsStore.visibleStandbyShown);
  let localIdleSuspendVisible = $state<boolean>(settingsStore.visibleStandbyShown);
  let localIdleSuspendMinutes = $state<number>(Math.max(1, settingsStore.idleSuspendMinutes));
  /** 세션 닫는 방식: sent only when changed from what was shown. */
  let shownIdleSuspendMode = $state<IdleSuspendMode>(settingsStore.idleSuspendMode);
  let localIdleSuspendMode = $state<IdleSuspendMode>(settingsStore.idleSuspendMode);
  let localLogRetentionDays = $state<number>(settingsStore.logRetentionDays);
  let localRunAsAdmin = $state<boolean>(settingsStore.runAsAdmin);
  let localCheckAppUpdate = $state<boolean>(settingsStore.checkAppUpdate);
  let localAutoRestore = $state<boolean>(settingsStore.autoRestore);

  // 관리자 권한 — desktop app only (the preload bridge exposes the state).
  type HostApp = { getInfo(): Promise<{ elevated?: boolean }>; relaunchElevated?(): Promise<boolean> };
  const hostApp = (globalThis as { aiExplorerHost?: { app?: HostApp } }).aiExplorerHost?.app;
  /** null until known; stays null outside the desktop app. */
  let elevated = $state<boolean | null>(null);
  $effect(() => {
    hostApp?.getInfo().then((i) => { elevated = i.elevated === true; }).catch(() => {});
  });
  let relaunching = $state(false);
  async function relaunchElevated(): Promise<void> {
    if (!hostApp?.relaunchElevated) return;
    relaunching = true;
    try {
      if (!(await hostApp.relaunchElevated())) toastStore.show('관리자 권한 요청이 취소되었습니다');
    } catch (err) {
      toastStore.show(`다시 시작 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      relaunching = false;
    }
  }
  /** Gates the process-termination warning shown when turning idle-suspend ON. */
  let idleSuspendConfirmOpen = $state(false);
  /** Gates the data-folder change warning — where every new tab's log and
   *  new project goes, so it never changes without the user seeing what
   *  that means. */
  let dataPathConfirmOpen = $state(false);
  const dataPathChanged = $derived(
    !!settingsStore.dataPath && !samePath(settingsStore.dataPath, localDataPath),
  );
  let localAutoUpdateCli = $state<boolean>(settingsStore.autoUpdateCli);
  /** What 자동 업데이트 was when this dialog opened (or last applied). Sent
   *  only when switched here: a stale copy (the CLI update notice answered
   *  meanwhile) must not be saved back as a choice. */
  let shownAutoUpdateCli = settingsStore.autoUpdateCli;

  let saveError = $state('');
  let saving = $state(false);
  let pickerOpen = $state(false);

  // ─── Pane assignment grid behaviour — keyed off LOCAL layout choice ─────
  // 세로탭 그룹: every slot ①–④ is in use (a 4분할 group), whatever the
  // (hidden) pane split.
  const activePaneCount = $derived(
    localScreenStyle === 'groups' || localLayout === 'four' ? 4 : localLayout === 'two' ? 2 : 1,
  );
  function isPaneDisabled(index: number): boolean { return index >= activePaneCount; }

  const SLOT_MARKS = ['①', '②', '③', '④'];
  function paneLabelFor(index: number, paneId: FourPaneId): string {
    if (localScreenStyle === 'groups') return `${SLOT_MARKS[index]} ${PANE_POSITION_LABELS[paneId]}`;
    if (index < activePaneCount) {
      if (localLayout === 'single') return '단일 페인';
      if (localLayout === 'two') return index === 0 ? '왼쪽' : '오른쪽';
    }
    return PANE_POSITION_LABELS[paneId];
  }

  function toolLabel(t: Tool): string { return TOOL_LABELS[t]; }

  function openPicker(): void { pickerOpen = true; }
  function onPickerConfirm(path: string): void {
    localDataPath = path;
    pickerOpen = false;
  }

  // ─── Commit all changes ────────────────────────────────────────────────
  async function save(): Promise<void> {
    if (saving) return;
    saveError = '';

    // Validate no duplicate tool assignments in visible panes — CLI 모드에서만
    // 의미가 있다 (free 모드에서는 할당이 사용되지 않고 편집도 잠김). 세로탭
    // 그룹은 CLI로 영역을 찾지 않아 중복을 허용한다 (첫 설정 안내와 같은 규칙).
    if (localPaneMode === 'cli' && hasDuplicatePane(localAssignments, localLayout, localScreenStyle)) {
      saveError = '페인 도구 할당에 중복된 CLI가 있습니다.';
      return;
    }
    if (!localDataPath.trim()) {
      saveError = '데이터 폴더를 비워둘 수 없습니다.';
      return;
    }

    const badCli = findBadExtraArgs(localCliOptions);
    if (badCli) {
      saveError = `${TOOL_LABELS[badCli]} 추가 실행 인자에 & | < > ^ 문자나 줄바꿈은 사용할 수 없습니다.`;
      activeSection = 'clisettings';
      cliTab = badCli;
      return;
    }

    if (dataPathChanged) {
      dataPathConfirmOpen = true;
      return;
    }
    await confirmIdleThenSave();
  }

  async function confirmIdleThenSave(): Promise<void> {
    // Turning idle-suspend ON (off→on) can kill background processes that run
    // without output — confirm before committing. Already-on, or turning it
    // off, needs no prompt.
    if (localIdleSuspendEnabled && !settingsStore.idleSuspendEnabled) {
      idleSuspendConfirmOpen = true;
      return;
    }

    await performSave();
  }

  /** The actual commit, split out so the idle-suspend confirm modal can invoke
   *  it after the user accepts the process-termination warning. */
  async function performSave(): Promise<void> {
    saving = true;
    // Read before any await: the values the confirm dialog just showed.
    const visibleSent = visibleStandbyToSend({
      enabled: localIdleSuspendEnabled, wasEnabled: settingsStore.idleSuspendEnabled,
      visible: localIdleSuspendVisible, shown: shownIdleSuspendVisible,
    });
    // Hidden while 유휴 탭 자동 종료 is off: a choice made before turning it
    // off is not sent (as 보고 있는 탭도 닫기).
    const modeSent = localIdleSuspendEnabled && localIdleSuspendMode !== shownIdleSuspendMode
      ? localIdleSuspendMode : undefined;
    try {
      // What 화면 shows is saved; a hidden field keeps its stored value.
      const screen = screenValuesToSave(
        {
          screenStyle: settingsStore.screenStyle,
          paneMode: settingsStore.paneMode,
          layoutMode: (settingsStore.layoutMode ?? layoutStore.mode) as LayoutMode,
          tabStyle: settingsStore.tabStyle,
          paneAssignments: settingsStore.paneAssignments,
        },
        {
          screenStyle: localScreenStyle,
          paneMode: localPaneMode,
          layoutMode: localLayout,
          tabStyle: localTabStyle,
          paneAssignments: localAssignments,
        },
      );
      // Layout first: it remaps tabs across panes, which the workspace observes
      // immediately. Only apply if it actually changed.
      if (screen.layoutMode !== layoutStore.mode) {
        await onLayoutChange(screen.layoutMode);
      }

      await settingsStore.update({
        dataPath: localDataPath.trim(),
        layoutMode: screen.layoutMode,
        cliOptions: buildCliOptions(localCliOptions),
        cliSignals: localCliSignals,
        paneAssignments: screen.paneAssignments,
        paneMode: screen.paneMode,
        tabStyle: screen.tabStyle,
        screenStyle: screen.screenStyle,
        // Clamped to what the daemon accepts (shared/settings.ts) so out-of-range
        // typing degrades gracefully instead of a 400. Empty font family =
        // reset to the default stack (schema requires a non-empty string).
        terminalLineHeight: clampSetting('terminalLineHeight', Number(Number(localLineHeight || 1).toFixed(2))),
        terminalFontFamily: localFontFamily.trim() || DEFAULT_TERMINAL_FONT_FAMILY,
        cursorBlink: localCursorBlink,
        workDoneNotify: localWorkDoneNotify,
        idleSuspendEnabled: localIdleSuspendEnabled,
        ...(visibleSent !== undefined ? { idleSuspendVisible: visibleSent } : {}),
        idleSuspendMinutes: clampSetting('idleSuspendMinutes', Math.round(localIdleSuspendMinutes) || 10),
        ...(modeSent !== undefined ? { idleSuspendMode: modeSent } : {}),
        logRetentionDays: Number.isFinite(localLogRetentionDays)
          ? clampSetting('logRetentionDays', Math.round(localLogRetentionDays))
          : SETTINGS.logRetentionDays.absent,
        runAsAdmin: localRunAsAdmin,
        checkAppUpdate: localCheckAppUpdate,
        autoRestore: localAutoRestore,
        ...(localAutoUpdateCli !== shownAutoUpdateCli ? { autoUpdateCli: localAutoUpdateCli } : {}),
      });

      // The dialog now shows what was saved, hidden fields included.
      localLayout = screen.layoutMode;
      localTabStyle = screen.tabStyle;
      localAssignments = { ...screen.paneAssignments };
      shownAutoUpdateCli = localAutoUpdateCli;
      // What was sent is what shows now (the switch itself is left as is,
      // in case it was flipped again while saving).
      if (visibleSent !== undefined) shownIdleSuspendVisible = visibleSent;
      if (modeSent !== undefined) shownIdleSuspendMode = modeSent;
      toastStore.show('설정 적용됨');
      // "적용"은 저장만 — 모달은 유지(연속 편집 가능). "닫기" 버튼이 분리됨.
    } catch (err) {
      saveError = err instanceof Error ? err.message : String(err);
    } finally {
      saving = false;
    }
  }

  // ─── 공통 지침 ────────────────────────────────────────────────────────
  // The editor saves files on its own (not through 적용), so its drafts must
  // not vanish silently: it stays mounted once opened (switching sections
  // keeps the text) and every way out of Settings asks first.
  let rulesVisited = $state(false);
  let rulesDirty = $state(false);
  $effect(() => { if (activeSection === 'rules') rulesVisited = true; });
  /** Leave action waiting for "버리고 닫기"; non-null = that confirm is open. */
  let pendingLeave = $state<(() => void) | null>(null);
  /** 스킬 panel confirm dialog open — it handles Escape itself. */
  let skillsDialogOpen = $state(false);
  /** CLI 버전 panel dialog open (update confirm, install guide, restart offer). */
  let cliVersionDialogOpen = $state(false);
  /** 원격 웹 panel confirm dialog open — it handles Escape itself. */
  let remoteDialogOpen = $state(false);
  /** 공통 지침's 추천 지침 preview open — it handles Escape itself. */
  let rulesDialogOpen = $state(false);
  function guardLeave(leave: () => void): void {
    if (rulesDirty) { pendingLeave = leave; return; }
    leave();
  }
  const requestClose = (): void => guardLeave(onClose);

  function onWindowKeydown(e: KeyboardEvent): void {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    // A dialog on top of Settings handles its own Escape — don't also close
    // Settings underneath it with the same key press.
    if (pendingLeave || idleSuspendConfirmOpen || dataPathConfirmOpen || pickerOpen
      || cliVersionDialogOpen || skillsDialogOpen
      || remoteDialogOpen || rulesDialogOpen) return;
    requestClose();
  }
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div class="overlay" onclick={requestClose} role="presentation">
  <aside class="modal" onclick={(e) => e.stopPropagation()} role="dialog" aria-label="설정">

    <!-- ── Header ─────────────────────────────────────────────────────── -->
    <header>
      <h3>설정</h3>
      <button class="close" onclick={requestClose} aria-label="닫기">×</button>
    </header>

    <!-- ── Body: left nav + right content ────────────────────────────── -->
    <div class="spa-body">

      <!-- Left nav -->
      <nav class="side-nav" aria-label="설정 섹션">
        {#each NAV_ITEMS as item}
          <button
            class="nav-btn"
            class:active={activeSection === item.id}
            onclick={() => (activeSection = item.id)}
            aria-current={activeSection === item.id ? 'page' : undefined}
          >
            {item.label}
          </button>
        {/each}
      </nav>

      <!-- Right content pane -->
      <div class="content-pane">

        <!-- ── 일반 ──────────────────────────────────────────────────── -->
        {#if activeSection === 'general'}
          <section>
            <h4>데이터 폴더</h4>
            <p class="desc">새 프로젝트와 세션 기록이 저장되는 위치</p>
            <div class="folder-row">
              <input bind:value={localDataPath} placeholder="/path/to/data" />
              <button class="browse" onclick={openPicker} title="폴더 탐색">찾아보기</button>
            </div>
            {#if dataPathChanged}
              <p class="datapath-caution">
                ⚠ 기존 프로젝트와 기록은 옮겨지지 않습니다. 적용할 때 한 번 더 확인합니다.
              </p>
            {/if}
          </section>
          <section>
            <h4>세션 로그 보관</h4>
            <p class="desc">종료된 탭의 출력 기록을 보관할 기간 · 0이면 지우지 않습니다</p>
            <div class="field-row">
              <input
                id="log-retention-days"
                class="num"
                type="number"
                min="0"
                max="3650"
                step="1"
                aria-label="보관 기간 (일)"
                bind:value={localLogRetentionDays}
              />
              <span class="unit">일</span>
            </div>
          </section>
          <section>
            <h4>탭 자동 복원</h4>
            <label class="toggle-label">
              <span class="toggle-track" class:on={localAutoRestore}>
                <input
                  class="sr-only"
                  type="checkbox"
                  checked={localAutoRestore}
                  onchange={(e) => (localAutoRestore = (e.target as HTMLInputElement).checked)}
                />
                <span class="toggle-thumb"></span>
              </span>
              <span class="toggle-text">앱을 다시 켜면 이전 탭 자동 복원</span>
              <span class="tag">다음 실행부터</span>
            </label>
            <p class="hint">
              앱을 켤 때 화면에 보이던 탭을 대화를 이어 다시 엽니다. 나머지 탭은 흐리게 남아 있다가 누르면 열립니다.
            </p>
          </section>
          {#if hostApp}
            <section>
              <h4>앱 업데이트</h4>
              <label class="toggle-label">
                <span class="toggle-track" class:on={localCheckAppUpdate}>
                  <input
                    class="sr-only"
                    type="checkbox"
                    checked={localCheckAppUpdate}
                    onchange={(e) => (localCheckAppUpdate = (e.target as HTMLInputElement).checked)}
                  />
                  <span class="toggle-thumb"></span>
                </span>
                <span class="toggle-text">새 버전 자동 확인</span>
              </label>
              <p class="hint">
                하루에 한 번 GitHub에서 새 버전을 확인해 미리 내려받고 위쪽에 알립니다. 쓰는 중에는 설치하지 않으며,
                알림에서 지금 업데이트를 누르거나 앱을 다음에 켤 때 설치합니다. 끄면 앱 정보에서 직접 확인할 수 있습니다.
              </p>
            </section>
            <section>
              <h4>관리자 권한</h4>
              <label class="toggle-label">
                <span class="toggle-track" class:on={localRunAsAdmin}>
                  <input
                    class="sr-only"
                    type="checkbox"
                    checked={localRunAsAdmin}
                    onchange={(e) => (localRunAsAdmin = (e.target as HTMLInputElement).checked)}
                  />
                  <span class="toggle-thumb"></span>
                </span>
                <span class="toggle-text">관리자 권한으로 실행</span>
                <span class="tag">다음 실행부터</span>
              </label>
              <p class="hint">
                모든 탭이 관리자 권한을 갖습니다. 실행할 때마다 UAC 확인 창이 뜨고, 탐색기에서 끌어다 놓기가 막힙니다.
                설치 파일을 직접 실행해 새 버전을 설치할 때는 앱을 먼저 종료하세요.
              </p>
              {#if elevated !== null}
                <p class="hint admin-state">
                  현재: {elevated ? '관리자 권한으로 실행 중' : '일반 권한으로 실행 중'}
                  {#if settingsStore.runAsAdmin && !elevated}
                    <button class="admin-relaunch" disabled={relaunching} onclick={relaunchElevated}>
                      지금 관리자로 다시 시작
                    </button>
                  {/if}
                </p>
              {/if}
            </section>
          {/if}
          {#if onOpenOnboarding}
            <section>
              <h4>첫 설정 안내</h4>
              <p class="desc">CLI 설치·화면 구성·주요 옵션을 처음 설정 순서대로 다시 봅니다</p>
              <button class="browse" onclick={() => guardLeave(() => onOpenOnboarding?.())}>다시 보기</button>
            </section>
          {/if}

        <!-- ── 화면 (화면 구성 · 분할 · 탭 · 페인 도구) ──────────────── -->
        {:else if activeSection === 'pane'}
          <section>
            <h4>화면 구성</h4>
            <div class="mode-grid">
              <button class:active={localScreenStyle === 'panes'} onclick={() => (localScreenStyle = 'panes')}>
                <strong>영역별 탭</strong>
                <span>분할 영역마다 가로 탭 줄 (지금까지의 방식)</span>
              </button>
              <button class:active={localScreenStyle === 'groups'} onclick={() => (localScreenStyle = 'groups')}>
                <strong>세로탭 그룹</strong>
                <span>왼쪽 세로탭의 그룹 하나가 한 화면, 영역마다 탭 하나</span>
              </button>
            </div>
            {#if localScreenStyle !== settingsStore.screenStyle}
              <p class="desc screen-style-note">
                {#if localScreenStyle === 'groups'}
                  탭은 닫히지 않습니다. 지금 열린 탭은 처음에 모두 왼쪽의 '미배치 탭'에 놓입니다.
                  ＋로 2분할·4분할 그룹을 만들고, 탭을 우클릭해 '그룹으로 이동'으로 옮기세요.
                  다시 영역별 탭으로 돌아오면 탭은 원래 자리 그대로입니다.
                {:else}
                  탭은 닫히지 않고 각자 원래 있던 영역으로 돌아갑니다. 만든 그룹은 그대로 남아 있어
                  나중에 세로탭 그룹으로 돌아오면 다시 보입니다.
                {/if}
              </p>
            {:else if localScreenStyle === 'groups'}
              <p class="desc screen-split-note">화면 분할(2분할·4분할)은 세로탭의 ＋로 그룹을 만들 때 그룹마다 고릅니다.</p>
            {/if}
          </section>

          <!-- 영역별 탭 only: under 세로탭 그룹 each group picks its own split
               and has no tab strip. Hidden values are kept (screenValuesToSave). -->
          {#if localScreenStyle !== 'groups'}
          <section>
            <h4>화면 분할</h4>
            <div class="layout-grid">
              <button class:active={localLayout === 'four'} onclick={() => (localLayout = 'four')} title="4분할">
                <span class="preview-grid p4"><span></span><span></span><span></span><span></span></span>
                4분할
              </button>
              <button class:active={localLayout === 'two'} onclick={() => (localLayout = 'two')} title="2분할">
                <span class="preview-grid p2"><span></span><span></span></span>
                2분할
              </button>
              <button class:active={localLayout === 'single'} onclick={() => (localLayout = 'single')} title="단일">
                <span class="preview-grid p1"><span></span></span>
                단일
              </button>
            </div>
          </section>
          {/if}

          <section>
            <h4>탭 생성 방식</h4>
            <p class="desc">+ 버튼으로 새 탭을 만들 때</p>
            <div class="mode-grid">
              <button class:active={localPaneMode === 'cli'} onclick={() => (localPaneMode = 'cli')}>
                <strong>CLI 모드</strong>
                <span>페인마다 정한 CLI로 바로 열기</span>
              </button>
              <button class:active={localPaneMode === 'free'} onclick={() => (localPaneMode = 'free')}>
                <strong>Free 모드</strong>
                <span>+ 버튼에서 CLI와 프로젝트 고르기</span>
              </button>
            </div>
          </section>

          {#if localScreenStyle !== 'groups'}
          <section>
            <h4>탭 표시 방식</h4>
            <div class="mode-grid three">
              <button class:active={localTabStyle === 'tabs'} onclick={() => (localTabStyle = 'tabs')}>
                <strong>가로 탭</strong>
                <span>한 줄로 나열</span>
              </button>
              <button class:active={localTabStyle === 'list'} onclick={() => (localTabStyle = 'list')}>
                <strong>목록</strong>
                <span>현재 탭만, 클릭하면 목록</span>
              </button>
              <button class:active={localTabStyle === 'auto'} onclick={() => (localTabStyle = 'auto')}>
                <strong>자동</strong>
                <span>넘칠 때만 목록으로</span>
              </button>
            </div>
          </section>
          {/if}

          <!-- CLI 모드 only: Free picks the CLI from the + menu each time. -->
          {#if localPaneMode === 'cli'}
          <section>
            <h4>페인별 CLI</h4>
            <p class="desc">
              {localScreenStyle === 'groups' ? '그룹의 빈 영역에서 새 탭을 열 때 쓸 CLI (2분할 그룹은 ①②)'
                : 'CLI 모드에서 각 페인의 새 탭이 쓸 CLI'}
            </p>
            <div class="pane-grid">
              {#each FOUR_PANE_IDS as paneId, i}
                <div class="pane-row" class:pane-disabled={isPaneDisabled(i)}>
                  <label for={`pane-assignment-${paneId}`}>
                    <span class="dot" style:background={localAssignments[paneId] ? TOOL_COLORS[localAssignments[paneId] as Tool] : '#555'}></span>
                    {paneLabelFor(i, paneId)}
                  </label>
                  <select
                    id={`pane-assignment-${paneId}`}
                    value={localAssignments[paneId] ?? ''}
                    onchange={(e) => {
                      const v = (e.target as HTMLSelectElement).value;
                      localAssignments = { ...localAssignments, [paneId]: (v || undefined) as Tool | undefined };
                    }}
                    disabled={isPaneDisabled(i)}
                  >
                    <option value="">없음</option>
                    {#each offeredTools(SUPPORTED_TOOLS, localAssignments[paneId]) as tool}
                      <option value={tool}>{toolLabel(tool)}</option>
                    {/each}
                  </select>
                </div>
              {/each}
            </div>
          </section>
          {/if}

        <!-- ── 터미널 ─────────────────────────────────────────────────── -->
        {:else if activeSection === 'terminal'}
          <TerminalSettingsPanel
            bind:lineHeight={localLineHeight}
            bind:fontFamily={localFontFamily}
            bind:cursorBlink={localCursorBlink}
            bind:workDoneNotify={localWorkDoneNotify}
            bind:idleSuspendEnabled={localIdleSuspendEnabled}
            bind:idleSuspendVisible={localIdleSuspendVisible}
            bind:idleSuspendMinutes={localIdleSuspendMinutes}
            bind:idleSuspendMode={localIdleSuspendMode}
          />

        {:else if activeSection === 'folders'}
          <ProjectFoldersPanel />

        <!-- ── CLI 설정 ───────────────────────────────────────────── -->
        {:else if activeSection === 'clisettings'}
          <CliOptionsPanel
            bind:options={localCliOptions}
            bind:signals={localCliSignals}
            bind:tab={cliTab}
            tabs={CLI_OPTION_TABS}
          />

        <!-- ── 스킬 ───────────────────────────────────────────────── -->
        {:else if activeSection === 'skills'}
          <SkillsPanel bind:dialogOpen={skillsDialogOpen} />

        <!-- ── 원격 웹 ───────────────────────────────────────────── -->
        {:else if activeSection === 'remote'}
          <RemoteWebPanel bind:dialogOpen={remoteDialogOpen} />
        {/if}

        <!-- ── CLI 버전 — always mounted so an update finished while looking
             at another section still offers its restart; shows only when
             active. ── -->
        <CliVersionPanel
          active={activeSection === 'cli'}
          bind:autoUpdate={localAutoUpdateCli}
          bind:dialogOpen={cliVersionDialogOpen}
        />

        <!-- ── 공통 지침 — kept mounted after the first visit so drafts
             survive switching sections. ── -->
        {#if rulesVisited}
          <div class="rules-host" style:display={activeSection === 'rules' ? 'block' : 'none'}>
            <AgentRulesPanel bind:dirty={rulesDirty} bind:dialogOpen={rulesDialogOpen} />
          </div>
        {/if}

      </div><!-- /content-pane -->
    </div><!-- /spa-body -->

    <!-- ── Footer save bar ────────────────────────────────────────────── -->
    <footer class="save-bar">
      {#if saveError}<span class="save-error">{saveError}</span>{/if}
      <div class="footer-actions">
        <button class="primary" onclick={save} disabled={saving}>
          {saving ? '적용 중…' : '적용'}
        </button>
        <button class="secondary" onclick={requestClose} disabled={saving}>닫기</button>
      </div>
    </footer>

  </aside>
</div>

{#if dataPathConfirmOpen}
  <DataPathChangeConfirm
    from={settingsStore.dataPath ?? ''}
    to={localDataPath.trim()}
    onConfirm={async () => { dataPathConfirmOpen = false; await confirmIdleThenSave(); }}
    onCancel={() => { dataPathConfirmOpen = false; }}
  />
{/if}

{#if pendingLeave}
  <ConfirmModal
    title="저장하지 않은 공통 지침"
    message="공통 지침에 저장하지 않은 변경이 있습니다. 버리고 닫을까요?"
    confirmLabel="버리고 닫기"
    cancelLabel="계속 편집"
    onConfirm={() => { const leave = pendingLeave; pendingLeave = null; leave?.(); }}
    onCancel={() => { pendingLeave = null; activeSection = 'rules'; }}
  />
{/if}

{#if idleSuspendConfirmOpen}
  <ConfirmModal
    title="유휴 탭 자동 종료 켜기"
    message={`Claude·Codex 탭은 ${localIdleSuspendVisible ? '보고 있어도' : '화면에 안 보이면'} 작업을 마치고 정한 시간이 지나면 ${localIdleSuspendMode === 'confirm' ? '세션 닫기를 제안하고(세션 닫기를 눌러야 닫으며, 키를 누르면 같은 대화로 이어서 다시 엶)' : '세션을 닫고(키를 누르면 같은 대화로 이어서 다시 엶)'}, 그 밖의 탭은 화면에 안 보이는 채 정한 시간 동안 출력이 없으면 자동으로 종료합니다. CLI가 띄운 프로그램(셸·서버)이나 Claude의 백그라운드 에이전트, Antigravity의 실행 중인 작업이 남아 있는 탭은 종료하지 않습니다. 그래도 이 앱이 알아보지 못하는 작업은 출력 없이 도는 중이면 함께 끝날 수 있습니다. 종료된 탭은 다시 열 수 있지만, 진행 중이던 작업은 중단됩니다. 계속하시겠어요?`}
    confirmLabel="켜기"
    cancelLabel="취소"
    onConfirm={async () => { idleSuspendConfirmOpen = false; await performSave(); }}
    onCancel={() => { idleSuspendConfirmOpen = false; }}
  />
{/if}

{#if pickerOpen}
  <FolderPickerModal
    initial={localDataPath || undefined}
    onConfirm={onPickerConfirm}
    onCancel={() => (pickerOpen = false)}
  />
{/if}

<style>
  .overlay {
    position: fixed; inset: 0; background: rgba(0,0,0,0.55); z-index: 40;
    display: flex; align-items: center; justify-content: center; padding: 16px;
  }
  .datapath-caution {
    margin: 0.5rem 0 0; padding: 0.45rem 0.6rem; border: 1px solid #7a5a1e; background: #3a2f1a;
    color: #f0d090; border-radius: 4px; font-size: 0.8rem; line-height: 1.45;
  }
  .modal {
    /* Fixed size so switching sections doesn't resize the dialog; long
       sections scroll inside the content pane. */
    width: min(820px, calc(100vw - 32px));
    height: min(640px, calc(100vh - 32px));
    background: #1e1e1e; border: 1px solid #3a3a3a; border-radius: 8px;
    box-shadow: 0 18px 48px rgba(0,0,0,0.55);
    color: #ddd;
    overflow: hidden;
    display: flex; flex-direction: column;
  }

  /* ─── Header ────────────────────────────────────────────────────────── */
  header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 0.55rem 1.1rem; border-bottom: 1px solid #3a3a3a;
    flex-shrink: 0;
  }
  h3 { margin: 0; font-size: 0.92rem; font-weight: 600; }
  .close {
    background: transparent; border: 0; color: #aaa; font-size: 1.2rem;
    cursor: pointer; line-height: 1; padding: 0;
  }
  .close:hover { color: #ddd; }

  /* ─── SPA body: nav + content ───────────────────────────────────────── */
  .spa-body {
    flex: 1;
    display: flex;
    min-height: 0; /* allow children to shrink/scroll */
    overflow: hidden;
  }

  /* ─── Left nav ──────────────────────────────────────────────────────── */
  .side-nav {
    width: 150px;
    flex-shrink: 0;
    border-right: 1px solid #2c2c2c;
    display: flex;
    flex-direction: column;
    padding: 6px 0;
    overflow-y: auto;
  }
  .nav-btn {
    padding: 9px 16px;
    background: transparent;
    border: 0;
    border-left: 3px solid transparent;
    color: #aaa;
    text-align: left;
    cursor: pointer;
    font-size: 0.84rem;
    line-height: 1.3;
    white-space: nowrap;
  }
  .nav-btn:hover:not(.active) {
    background: #232323;
    color: #ddd;
  }
  .nav-btn.active {
    background: #2a2a2a;
    color: #ddd;
    border-left-color: #4080ff;
  }

  /* ─── Right content pane ────────────────────────────────────────────── */
  .content-pane {
    flex: 1;
    min-width: 0;
    overflow-y: auto;
    padding: 6px 22px 16px;
  }
  /* 공통 지침 fills the pane so its editor can take the remaining height. */
  .rules-host { height: 100%; }

  /* ─── Section headings + descriptions ───────────────────────────────── */
  /* One scale for the whole dialog: heading 0.84 / control text 0.84 /
     description 0.78 / hint under a control 0.76. */
  h4 {
    display: flex; align-items: center; gap: 0.5rem;
    margin: 0 0 0.3rem 0; font-size: 0.84rem; font-weight: 600; color: #e0e0e0;
  }
  .desc { margin: 0 0 0.55rem 0; font-size: 0.78rem; color: #8e8e8e; line-height: 1.45; }
  section { padding: 0.85rem 0; border-top: 1px solid #2a2a2a; }
  section:first-of-type { border-top: 0; }
  /* One-line explanation under a toggle, aligned with its label text. */
  .hint { margin: 0.2rem 0 0.75rem 2.8rem; font-size: 0.76rem; color: #858585; line-height: 1.45; }
  .hint:last-child { margin-bottom: 0; }
  /* "새 탭부터" etc. — when a change takes effect, as a small label instead
     of a repeated sentence. */
  .tag {
    flex-shrink: 0; font-size: 0.66rem; font-weight: 500; color: #8fb3d9;
    border: 1px solid #34506b; border-radius: 3px; padding: 0 5px; line-height: 1.5;
  }

  /* ─── Bottom save bar ───────────────────────────────────────────────── */
  .save-bar {
    flex-shrink: 0;
    display: flex; align-items: center; justify-content: space-between;
    gap: 0.6rem;
    padding: 0.6rem 1.1rem;
    border-top: 1px solid #3a3a3a;
    background: #1a1a1a;
  }
  .save-error {
    color: #ff6060; font-size: 0.78rem; flex: 1; min-width: 0;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .footer-actions { display: flex; gap: 6px; margin-left: auto; }
  .footer-actions .primary {
    padding: 0.4rem 1rem; background: #4080ff; color: white;
    border: 0; border-radius: 4px; cursor: pointer; font-size: 0.85rem;
  }
  .footer-actions .primary:hover:not(:disabled) { background: #3070ee; }
  .footer-actions .primary:disabled { opacity: 0.5; cursor: default; }
  .footer-actions .secondary {
    padding: 0.4rem 0.9rem; background: #2a2a2a; color: #ccc;
    border: 1px solid #444; border-radius: 4px; cursor: pointer; font-size: 0.82rem;
  }
  .footer-actions .secondary:hover:not(:disabled) { background: #353535; }
  .footer-actions .secondary:disabled { opacity: 0.5; cursor: default; }

  /* ─── Layout grid ───────────────────────────────────────────────────── */
  .layout-grid { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 6px; }
  .layout-grid button {
    padding: 0.5rem 0.25rem; background: #2a2a2a; color: #ddd;
    border: 1px solid #444; border-radius: 4px; cursor: pointer;
    display: flex; flex-direction: column; align-items: center; gap: 5px;
    font-size: 0.78rem;
  }
  .layout-grid button.active { background: #4080ff; border-color: #4080ff; color: white; }
  .layout-grid button:hover:not(.active) { background: #333; }
  .preview-grid { display: grid; width: 16px; height: 16px; gap: 2px; }
  .preview-grid span { background: currentColor; opacity: 0.5; border-radius: 1px; }
  .p4 { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; }
  .p2 { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr; }
  .p2 span { grid-row: 1; height: 16px; }
  .p1 { grid-template-columns: 1fr; grid-template-rows: 1fr; }
  .p1 span { width: 16px; height: 16px; }
  .layout-grid button.active .preview-grid span { opacity: 0.9; }

  /* ─── Tab-creation mode (CLI / Free) ────────────────────────────────── */
  .mode-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .mode-grid.three { grid-template-columns: 1fr 1fr 1fr; }
  .mode-grid button {
    padding: 0.55rem 0.7rem; background: #2a2a2a; color: #ddd;
    border: 1px solid #444; border-radius: 4px; cursor: pointer;
    display: flex; flex-direction: column; align-items: flex-start; gap: 3px;
    text-align: left;
  }
  .mode-grid button strong { font-size: 0.85rem; }
  .mode-grid button span { font-size: 0.74rem; color: #999; line-height: 1.35; }
  .mode-grid button.active { background: #4080ff; border-color: #4080ff; color: white; }
  .mode-grid button.active span { color: rgba(255, 255, 255, 0.85); }
  .mode-grid button:hover:not(.active) { background: #333; }
  /* Free 모드에서 사용되지 않는 할당 섹션 흐림 처리 (값은 보존) */
  .screen-split-note { margin-top: 8px; }
  .screen-style-note { margin-top: 8px; color: #d7b45a; line-height: 1.55; }

  /* ─── Pane assignment grid ──────────────────────────────────────────── */
  .pane-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
  .pane-row {
    display: flex; flex-direction: column; gap: 3px;
    background: #232323; border: 1px solid #3a3a3a; border-radius: 4px;
    padding: 4px 6px;
  }
  .pane-row label {
    display: flex; align-items: center; gap: 5px;
    font-size: 0.7rem; color: #ddd; font-weight: 500;
  }
  .pane-row .dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }
  .pane-row select {
    width: 100%; padding: 3px 5px;
    background: #2a2a2a; border: 1px solid #444; color: #ddd;
    border-radius: 3px; font-size: 0.76rem;
  }
  .pane-row select:focus { outline: none; border-color: #4080ff; }
  .pane-row.pane-disabled { opacity: 0.4; }
  .pane-row.pane-disabled select { cursor: not-allowed; }

  /* ─── Description / urls ────────────────────────────────────────────── */
  .admin-state { margin-top: 0.5rem; display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
  .admin-relaunch {
    background: #2a2a2a; color: #ddd; border: 1px solid #444; border-radius: 4px;
    padding: 0.2rem 0.6rem; font-size: 0.74rem; cursor: pointer;
  }
  .admin-relaunch:hover:not(:disabled) { background: #333; border-color: #555; }
  .admin-relaunch:disabled { opacity: 0.5; cursor: default; }

  /* Inputs sized to what they hold, not stretched across the dialog. */
  .field-row { display: flex; align-items: center; gap: 0.5rem; margin-top: 0.55rem; }
  .field-row input {
    padding: 0.3rem 0.5rem;
    background: #2a2a2a; border: 1px solid #444; color: #ddd;
    border-radius: 4px; font-size: 0.82rem;
    font-family: Consolas, 'Cascadia Mono', monospace;
  }
  .field-row input.num { width: 88px; }
  .field-row input:focus { outline: none; border-color: #4080ff; }
  .field-row .unit { font-size: 0.78rem; color: #888; }

  /* ─── Folder row ────────────────────────────────────────────────────── */
  .folder-row { display: flex; gap: 5px; }
  .folder-row input {
    flex: 1 1 0; min-width: 0; padding: 0.35rem 0.45rem;
    background: #2a2a2a; border: 1px solid #444; color: #ddd;
    border-radius: 4px; font-size: 0.8rem;
  }
  .folder-row input:focus { outline: none; border-color: #4080ff; }
  .browse {
    flex-shrink: 0; padding: 0.3rem 0.6rem;
    background: #2a2a2a; color: #bbb; border: 1px solid #444;
    border-radius: 4px; cursor: pointer; font-size: 0.78rem; white-space: nowrap;
  }
  .browse:hover { background: #333; color: #ddd; }

  /* ─── Toggle ────────────────────────────────────────────────────────── */
  .toggle-label {
    display: flex; align-items: center; gap: 0.55rem; cursor: pointer; user-select: none;
  }
  .toggle-track {
    position: relative; display: inline-block;
    width: 36px; height: 20px; flex-shrink: 0;
    background: #444; border-radius: 10px;
    transition: background 0.2s;
  }
  .toggle-track.on { background: #4080ff; }
  .toggle-thumb {
    position: absolute; top: 2px; left: 2px;
    width: 16px; height: 16px; background: #fff;
    border-radius: 50%; transition: left 0.2s;
    pointer-events: none;
  }
  .toggle-track.on .toggle-thumb { left: 18px; }
  .sr-only {
    position: absolute; width: 1px; height: 1px;
    padding: 0; margin: -1px; overflow: hidden;
    clip: rect(0,0,0,0); white-space: nowrap; border: 0;
  }
  .toggle-text { font-size: 0.84rem; color: #ddd; }

</style>