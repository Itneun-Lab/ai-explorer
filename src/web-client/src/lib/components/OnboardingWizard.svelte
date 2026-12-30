<script lang="ts">
  import { onDestroy } from 'svelte';
  import { HttpClient } from '../api/httpClient';
  import {
    FOUR_PANE_IDS, NODE_INSTALL, PANE_POSITION_LABELS, SUPPORTED_TOOLS,
    TOOL_COLORS, TOOL_INSTALL, TOOL_LABELS, isHiddenTool, offeredTools,
    type FourPaneId, type LayoutMode,
  } from '../constants';
  import type { CliOptions, PaneMode, ScreenStyle, TabStyle, Tool, ToolPrereqs } from '../api/types';
  import { openExternal } from '../openExternal';
  import { toastStore } from '../stores/toastStore.svelte';
  import {
    describeChanges, fitPaneAssignments, hasDuplicatePane, samePath, SCREEN_STYLE_LABEL, shownValues,
    ONBOARDING_TOOLS, YOLO_TOOLS, type OnboardingTool, type OnboardingValues,
  } from '../onboarding';
  import { settingsStore } from '../stores/settingsStore.svelte';
  import { toolAvailabilityStore } from '../stores/toolAvailabilityStore.svelte';
  import FolderPickerModal from './FolderPickerModal.svelte';
  import ToolInstallModal from './ToolInstallModal.svelte';
  import DataPathChangeConfirm from './DataPathChangeConfirm.svelte';
  import { friendlyUpdateError } from '../toolUpdateError';

  /**
   * Setup guide: data folder → CLI install (at least one) → screen layout →
   * main options → done. Shown once on a fresh install (`mode: 'first'`), or
   * when reopened from Settings (`'revisit'`), prefilled with the current
   * values so stepping through without touching anything changes nothing.
   * Nothing is saved until the last step, except — on first run only — the
   * data folder, which is confirmed when leaving step 1 as before.
   */
  let { mode, onComplete, onClose, onLayoutChange }: {
    mode: 'first' | 'revisit';
    onComplete: () => void;
    /** revisit only: leave without saving. */
    onClose?: () => void;
    /** revisit only: re-homes open tabs when the split changes. */
    onLayoutChange?: (m: LayoutMode) => Promise<void>;
  } = $props();

  const client = new HttpClient();
  type StepId = 'folder' | 'cli' | 'layout' | 'options' | 'done';
  const STEPS: { id: StepId; label: string }[] = [
    { id: 'folder', label: '데이터 폴더' },
    { id: 'cli', label: 'CLI 설치' },
    { id: 'layout', label: '화면 구성' },
    { id: 'options', label: '주요 옵션' },
    { id: 'done', label: '완료' },
  ];
  let stepIdx = $state(0);
  const step = $derived(STEPS[stepIdx]!.id);

  // ── values: start from what is in effect now ──────────────────────────
  function currentYolo(): Partial<Record<OnboardingTool, boolean>> {
    const out: Partial<Record<OnboardingTool, boolean>> = {};
    for (const t of YOLO_TOOLS) out[t] = settingsStore.cliOptions[t]?.yolo ?? settingsStore.yoloMode;
    return out;
  }
  function currentValues(): OnboardingValues {
    return {
      dataPath: settingsStore.dataPath ?? '',
      screenStyle: settingsStore.screenStyle,
      groupRailCollapsed: settingsStore.groupRailCollapsed,
      layoutMode: (settingsStore.layoutMode ?? 'four') as LayoutMode,
      paneMode: settingsStore.paneMode,
      tabStyle: settingsStore.tabStyle,
      paneAssignments: { ...settingsStore.paneAssignments },
      yolo: currentYolo(),
      autoUpdateCli: settingsStore.autoUpdateCli,
      autoRestore: settingsStore.autoRestore,
      runAsAdmin: settingsStore.runAsAdmin,
    };
  }
  const before = currentValues();
  let v = $state<OnboardingValues>(currentValues());
  /** The daemon writes onboardingDone:false only for a fresh install; an
   *  existing user (even one sent here by a missing layout) reads true. */
  const freshInstall = settingsStore.onboardingDone === false;

  let error = $state('');
  let busy = $state(false);
  let pickerOpen = $state(false);
  let confirmDataPath = $state(false);

  // ── step 1: data folder ───────────────────────────────────────────────
  const dataPathChanged = $derived(mode === 'revisit' && !samePath(before.dataPath, v.dataPath));

  // ── step 2: CLI install ───────────────────────────────────────────────
  let avail = $state<Record<OnboardingTool, boolean> | null>(null);
  let versions = $state<Partial<Record<string, string | null>>>({});
  let prereqs = $state<ToolPrereqs | null>(null);
  let copiedNode = $state(false);
  let checking = $state(false);
  let installing = $state<OnboardingTool | null>(null);
  let installSecs = $state(0);
  let installTimer: ReturnType<typeof setInterval> | null = null;
  let installError = $state<Partial<Record<OnboardingTool, string>>>({});
  let guideTool = $state<Tool | null>(null);

  const installed = $derived(avail ? ONBOARDING_TOOLS.filter((t) => avail![t]) : []);
  /** Installed CLIs the guide shows — not a hidden one (OpenCode). A first
   *  run needs one of these; `installed` still keeps a pane already set to a
   *  hidden CLI. */
  const shownInstalled = $derived(installed.filter((t) => !isHiddenTool(t)));
  const cliReady = $derived(mode === 'first' ? shownInstalled.length > 0 : installed.length > 0);
  const npmInstallable = (t: OnboardingTool): boolean =>
    !!TOOL_INSTALL[t]?.commands.some((c) => c.kind === 'npm') && t !== 'agy';
  /** CLIs that can only be installed through npm (no native installer). */
  const npmOnly = (t: OnboardingTool): boolean =>
    !!TOOL_INSTALL[t]?.commands.length && TOOL_INSTALL[t]!.commands.every((c) => c.kind === 'npm');
  const npmUsers = ONBOARDING_TOOLS.filter((t) => npmInstallable(t) && !isHiddenTool(t)).map((t) => TOOL_LABELS[t]).join('·');

  function copyNodeCommand(): void {
    navigator.clipboard.writeText(NODE_INSTALL.winget).then(() => {
      copiedNode = true;
      setTimeout(() => { copiedNode = false; }, 1500);
    }, () => toastStore.show('클립보드 복사 실패'));
  }

  async function checkClis(): Promise<void> {
    checking = true;
    try {
      const [a, p] = await Promise.all([client.getToolAvailability(true), client.getToolPrereqs(true)]);
      avail = a;
      prereqs = p;
      void client.getToolVersions(true).then((list) => {
        versions = Object.fromEntries(list.map((x) => [x.tool, x.current]));
      }).catch(() => { /* versions are a nicety */ });
    } catch (err) {
      error = `CLI 확인 실패: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      checking = false;
    }
  }

  async function install(t: OnboardingTool): Promise<void> {
    installing = t;
    installSecs = 0;
    installError = { ...installError, [t]: '' };
    installTimer = setInterval(() => { installSecs++; }, 1000);
    try {
      await client.updateTool(t);
      await checkClis();
      if (avail && !avail[t]) {
        installError = { ...installError, [t]: '설치는 끝났지만 아직 찾을 수 없습니다. 잠시 후 "다시 확인"을 눌러 주세요.' };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      installError = { ...installError, [t]: `설치 실패: ${friendlyUpdateError(TOOL_LABELS[t], msg)}` };
    } finally {
      if (installTimer) clearInterval(installTimer);
      installTimer = null;
      installing = null;
    }
  }
  onDestroy(() => { if (installTimer) clearInterval(installTimer); });

  // ── step 3: layout ─────────────────────────────────────────────────────
  const groups = $derived(v.screenStyle === 'groups');
  // 세로탭 그룹: a slot's CLI is the pane value at its place (① 왼쪽 위 …;
  // a 2분할 group uses ①②), so all four are shown.
  const activePaneCount = $derived(groups || v.layoutMode === 'four' ? 4 : v.layoutMode === 'two' ? 2 : 1);
  const SLOT_MARKS = ['①', '②', '③', '④'];
  function paneLabel(i: number, id: FourPaneId): string {
    if (groups) return `${SLOT_MARKS[i]} ${PANE_POSITION_LABELS[id]}`;
    if (v.layoutMode === 'single') return '단일 페인';
    if (v.layoutMode === 'two') return i === 0 ? '왼쪽' : '오른쪽';
    return PANE_POSITION_LABELS[id];
  }
  const isAiTool = (t: Tool): t is OnboardingTool => (ONBOARDING_TOOLS as readonly string[]).includes(t);
  const toolSelectable = (t: Tool): boolean => !isAiTool(t) || installed.includes(t);
  const duplicatePane = $derived(v.paneMode === 'cli' && hasDuplicatePane(v.paneAssignments, v.layoutMode, v.screenStyle));

  // ── navigation ─────────────────────────────────────────────────────────
  const canNext = $derived.by(() => {
    if (busy || installing) return false;
    if (step === 'folder') return v.dataPath.trim().length > 0;
    if (step === 'cli') return cliReady;
    if (step === 'layout') return !duplicatePane;
    return true;
  });

  async function next(): Promise<void> {
    error = '';
    if (step === 'folder' && mode === 'first') {
      // First run: confirm the folder now (validated by the daemon), as the
      // old first-run screen did — nothing lives there yet.
      busy = true;
      try {
        await settingsStore.update({ dataPath: v.dataPath.trim(), dataPathConfirmed: true });
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        return;
      } finally { busy = false; }
    }
    stepIdx = Math.min(stepIdx + 1, STEPS.length - 1);
    if (STEPS[stepIdx]!.id === 'cli' && avail === null) void checkClis();
    if (STEPS[stepIdx]!.id === 'layout' && mode === 'first') {
      // A pane pointing at a CLI that isn't installed can't open a tab.
      v.paneAssignments = fitPaneAssignments(v.paneAssignments, installed);
    }
  }
  function back(): void {
    error = '';
    stepIdx = Math.max(0, stepIdx - 1);
  }

  /** First run, once a CLI is in: leave screen layout and options as they
   *  are (the defaults, unless already changed) and go to the last step. */
  const canSkipRest = $derived(
    mode === 'first' && (step === 'cli' || step === 'layout' || step === 'options') && canNext,
  );
  function skipRest(): void {
    error = '';
    // The same fix-up next() makes on entering the layout step — a pane
    // bound to a CLI that isn't installed couldn't open a tab.
    v.paneAssignments = fitPaneAssignments(v.paneAssignments, installed);
    stepIdx = STEPS.length - 1;
  }

  const LAYOUT_LABELS: Record<LayoutMode, string> = { four: '4분할', two: '2분할', single: '단일' };
  const yoloOn = $derived(YOLO_TOOLS.filter((t) => installed.includes(t) && v.yolo[t]).map((t) => TOOL_LABELS[t]));

  // ── finish ─────────────────────────────────────────────────────────────
  const changes = $derived(describeChanges(before, shownValues(before, v)));

  function finish(): void {
    if (dataPathChanged) { confirmDataPath = true; return; }
    void save();
  }

  function buildCliOptions(): CliOptions {
    // Only YOLO is edited here; every other per-CLI option is kept as is.
    const out: CliOptions = { ...settingsStore.cliOptions };
    for (const t of YOLO_TOOLS) out[t] = { ...(out[t] ?? {}), yolo: !!v.yolo[t] };
    return out;
  }

  async function save(): Promise<void> {
    confirmDataPath = false;
    busy = true;
    error = '';
    // Fields the chosen 화면 구성 hides keep their old value.
    const out = shownValues(before, v);
    try {
      if (mode === 'revisit' && onLayoutChange && out.layoutMode !== before.layoutMode) {
        await onLayoutChange(out.layoutMode);
      }
      await settingsStore.update({
        ...(mode === 'revisit' ? { dataPath: out.dataPath.trim() } : {}),
        screenStyle: out.screenStyle,
        groupRailCollapsed: out.groupRailCollapsed,
        layoutMode: out.layoutMode,
        paneMode: out.paneMode,
        tabStyle: out.tabStyle,
        paneAssignments: out.paneAssignments,
        cliOptions: buildCliOptions(),
        autoUpdateCli: out.autoUpdateCli,
        // A fresh install chose 자동 업데이트 here: no "이제 동작합니다"
        // notice later. Not anyone else — revisiting the guide (or an
        // existing user sent through it) is no answer to that notice
        // unless they switched it, which the daemon counts on its own.
        ...(freshInstall ? { cliUpdateNoticeSeen: true } : {}),
        autoRestore: out.autoRestore,
        runAsAdmin: out.runAsAdmin,
        dataPathConfirmed: true,
        onboardingDone: true,
      });
      void toolAvailabilityStore.refresh();
      onComplete();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      if (error.includes('dataPath')) stepIdx = 0;
    } finally {
      busy = false;
    }
  }

  // 관리자 권한 — desktop app only.
  const hostApp = (globalThis as { aiExplorerHost?: { app?: unknown } }).aiExplorerHost?.app;

  function onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' && mode === 'revisit' && !pickerOpen && !guideTool && !confirmDataPath && !busy) onClose?.();
  }
</script>

<svelte:window onkeydown={onKey} />

<div class="overlay" role="presentation">
  <div class="modal" role="dialog" aria-label="첫 설정 안내">
    <header>
      <h3>{mode === 'first' ? 'AI Explorer 시작하기' : '첫 설정 안내'}</h3>
      {#if mode === 'revisit'}
        <button class="close" onclick={() => onClose?.()} aria-label="닫기" disabled={busy}>×</button>
      {/if}
    </header>

    <ol class="steps">
      {#each STEPS as s, i (s.id)}
        <li class:active={i === stepIdx} class:done={i < stepIdx}><span>{i + 1}</span>{s.label}</li>
      {/each}
    </ol>

    <div class="body">
      {#if step === 'folder'}
        <h4>데이터 폴더</h4>
        <p class="desc">탭의 세션 기록과 새 프로젝트가 저장되는 폴더입니다. 여유 공간이 충분한 드라이브를 권장합니다.</p>
        <p class="desc">
          <strong>기존 프로젝트는 옮기지 않아도 됩니다.</strong> 이미 작업 중인 폴더는 어디에 있든 그대로 열어
          쓸 수 있고(터미널에서 <code>cd 폴더</code> 후 CLI를 실행하는 것과 같습니다), 이 폴더에는 앱의 기록과
          앱에서 새로 만든 프로젝트만 저장됩니다.
        </p>
        <div class="path-row">
          <input bind:value={v.dataPath} placeholder="예: D:\AI Explorer\Data" disabled={busy} />
          <button class="ghost" onclick={() => (pickerOpen = true)} disabled={busy}>찾아보기</button>
        </div>
        {#if dataPathChanged}
          <div class="caution">
            <strong>⚠ 데이터 폴더가 바뀝니다.</strong> 기존 프로젝트와 기록은 옮겨지지 않고 현재 폴더에 남습니다.
            완료 전에 다시 한 번 확인합니다.
          </div>
        {:else if mode === 'first'}
          <p class="desc-faint">나중에 설정 › 일반에서 바꿀 수 있지만, 바꾸면 이후 기록만 새 폴더로 갑니다.</p>
        {/if}

      {:else if step === 'cli'}
        <div class="row-head">
          <h4>AI CLI 설치</h4>
          <button class="ghost small" onclick={checkClis} disabled={checking || !!installing}>
            {checking ? '확인 중…' : '다시 확인'}
          </button>
        </div>
        <p class="desc">사용할 AI CLI를 하나 이상 설치해야 다음으로 넘어갈 수 있습니다.</p>
        <p class="desc-faint">
          탭은 이 PC에 설치된 CLI를 그대로 실행합니다. 터미널에서 이미 쓰고 있다면 로그인, MCP 서버, CLAUDE.md·AGENTS.md
          같은 설정도 그대로 이어집니다.
        </p>

        <div class="node-box" class:missing={prereqs !== null && !prereqs.npm}>
          <div class="cli-row node-row">
            <span class="dot node-dot"></span>
            <span class="name">Node.js</span>
            {#if prereqs === null}
              <span class="state muted">확인 중…</span>
            {:else if prereqs.npm}
              <span class="state ok">✓ 설치됨{prereqs.nodeVersion ? ` · ${prereqs.nodeVersion}` : ''}</span>
            {:else}
              <span class="state warn-state">{prereqs.node ? 'npm을 찾을 수 없음' : '미설치'}</span>
              <span class="row-actions">
                <button class="primary small" onclick={() => openExternal(NODE_INSTALL.url)}>다운로드 페이지</button>
              </span>
            {/if}
          </div>
          <p class="node-note">{npmUsers}를 앱에서 바로 설치할 때 필요합니다 (npm 포함).</p>
          {#if prereqs && !prereqs.npm}
            {#if prereqs.winget}
              <p class="node-note">PowerShell에서 아래 명령을 실행하거나, 다운로드 페이지에서 <strong>LTS</strong> 설치 파일을 받으세요.</p>
              <div class="cmd-line">
                <code>{NODE_INSTALL.winget}</code>
                <button class="ghost small" onclick={copyNodeCommand}>{copiedNode ? '복사됨' : '복사'}</button>
              </div>
            {:else}
              <p class="node-note">다운로드 페이지에서 <strong>LTS</strong> 설치 파일을 받아 설치하세요.</p>
            {/if}
            <p class="node-note">설치가 끝나면 오른쪽 위 <strong>다시 확인</strong>을 누르세요. 앱을 다시 시작할 필요는 없습니다.</p>
          {/if}
        </div>

        <div class="cli-list">
          <!-- A hidden CLI (OpenCode) is not offered here even when installed;
               `installed` still counts it, so a pane already set to it keeps it. -->
          {#each ONBOARDING_TOOLS.filter((t) => !isHiddenTool(t)) as t (t)}
            <div class="cli-row">
              <span class="dot" style:background={TOOL_COLORS[t]}></span>
              <span class="name">{TOOL_LABELS[t]}</span>
              {#if avail === null}
                <span class="state muted">확인 중…</span>
              {:else if avail[t]}
                <span class="state ok">✓ 설치됨{versions[t] ? ` · ${versions[t]}` : ''}</span>
              {:else if installing === t}
                <span class="state busy"><span class="spin"></span>설치 중 · {installSecs}초</span>
              {:else}
                <span class="state muted">미설치{prereqs && !prereqs.npm && npmOnly(t) ? ' · Node.js 필요' : ''}</span>
                <span class="row-actions">
                  {#if npmInstallable(t) && prereqs?.npm}
                    <button class="primary small" onclick={() => install(t)} disabled={!!installing}>설치</button>
                  {/if}
                  <button class="ghost small" onclick={() => (guideTool = t)} disabled={!!installing}>설치 안내</button>
                </span>
              {/if}
            </div>
            {#if installError[t]}<p class="error small-err">{installError[t]}</p>{/if}
          {/each}
        </div>
        {#if avail && !cliReady}
          <p class="desc-faint">설치 안내에 따라 설치한 뒤 "다시 확인"을 누르세요.</p>
        {/if}

      {:else if step === 'layout'}
        <h4>화면 구성</h4>
        <div class="cards two">
          <button class="card" class:active={v.screenStyle === 'panes'} onclick={() => (v.screenStyle = 'panes' as ScreenStyle)}>
            <strong>영역별 탭</strong><span>분할 영역마다 가로 탭 줄</span>
          </button>
          <button class="card" class:active={v.screenStyle === 'groups'} onclick={() => (v.screenStyle = 'groups' as ScreenStyle)}>
            <strong>세로탭 그룹 <em class="rec">(추천)</em></strong><span>왼쪽 세로탭의 그룹 하나가 한 화면, 영역마다 탭 하나</span>
          </button>
        </div>
        {#if mode === 'revisit' && v.screenStyle !== before.screenStyle}
          <p class="desc-faint">
            {#if groups}
              탭은 닫히지 않습니다. 지금 열린 탭은 처음에 모두 왼쪽의 '미배치 탭'에 놓이고, 영역별 탭으로 돌아오면 원래 자리 그대로입니다.
            {:else}
              탭은 닫히지 않고 각자 원래 있던 영역으로 돌아갑니다. 만든 그룹은 남아 있어 세로탭 그룹으로 돌아오면 다시 보입니다.
            {/if}
          </p>
        {/if}

        {#if groups}
          <p class="desc-faint">
            시작한 뒤 왼쪽 세로탭의 ＋로 2분할·4분할 그룹을 만듭니다(그룹마다 분할을 따로 고릅니다).
            탭은 세로탭에서 끌어다 그룹의 영역에 놓거나, 우클릭 › 그룹으로 이동으로 옮깁니다.
          </p>
        {:else}
        <h4>화면 분할</h4>
        <div class="cards three">
          {#each [['four', '4분할', '여러 CLI 동시 운용'], ['two', '2분할', '집중 모드 / 좁은 화면'], ['single', '단일', '한 번에 하나']] as [m, label, d] (m)}
            <button class="card" class:active={v.layoutMode === m} onclick={() => (v.layoutMode = m as LayoutMode)}>
              <span class="preview p{m}">{#each Array(m === 'four' ? 4 : m === 'two' ? 2 : 1) as _, i (i)}<i></i>{/each}</span>
              <strong>{label}</strong><span>{d}</span>
            </button>
          {/each}
        </div>
        {/if}
        <h4>탭 생성 방식</h4>
        <div class="cards two">
          <button class="card" class:active={v.paneMode === 'cli'} onclick={() => (v.paneMode = 'cli' as PaneMode)}>
            <strong>CLI 모드</strong><span>영역마다 정해 둔 CLI로 바로 생성</span>
          </button>
          <button class="card" class:active={v.paneMode === 'free'} onclick={() => (v.paneMode = 'free' as PaneMode)}>
            <strong>Free 모드 <em class="rec">(추천)</em></strong><span>+ 버튼에서 그때그때 CLI 선택</span>
          </button>
        </div>
        {#if v.paneMode === 'cli'}
          <div class="pane-grid">
            {#each FOUR_PANE_IDS.slice(0, activePaneCount) as id, i (id)}
              <label class="pane-row">
                <span class="dot" style:background={v.paneAssignments[id] ? TOOL_COLORS[v.paneAssignments[id] as Tool] : '#555'}></span>
                <span class="pane-name">{paneLabel(i, id)}</span>
                <select
                  value={v.paneAssignments[id] ?? ''}
                  onchange={(e) => {
                    const t = (e.target as HTMLSelectElement).value;
                    v.paneAssignments = { ...v.paneAssignments, [id]: (t || undefined) as Tool | undefined };
                  }}
                >
                  <option value="">없음</option>
                  {#each offeredTools(SUPPORTED_TOOLS, v.paneAssignments[id]) as t (t)}
                    <option value={t} disabled={!toolSelectable(t)}>{TOOL_LABELS[t]}{toolSelectable(t) ? '' : ' (미설치)'}</option>
                  {/each}
                </select>
              </label>
            {/each}
          </div>
          {#if groups}<p class="desc-faint">그룹의 빈 영역에서 새 탭을 열 때 쓸 CLI입니다. 2분할 그룹은 ①②를 씁니다.</p>{/if}
          {#if duplicatePane}<p class="error">같은 CLI를 두 영역에 지정할 수 없습니다.</p>{/if}
        {/if}
        {#if groups}
          <h4>세로탭</h4>
          {#if mode === 'first' && !before.groupRailCollapsed}
            <!-- No folding choice on a first run: someone who has never seen
                 the rail would start with it hidden and not know where it went. -->
            <p class="desc-faint">세로탭은 왼쪽에 항상 표시됩니다. 시작한 뒤 세로탭 맨 아래의 "탭 접기"로 접어 둘 수 있습니다.</p>
          {:else}
          <label class="toggle">
            <input type="checkbox" bind:checked={v.groupRailCollapsed} />세로탭 접어 두기
          </label>
          <p class="desc-faint">켜면 세로탭이 왼쪽 가장자리의 얇은 띠로 접히고, 마우스를 올릴 때만 나옵니다. 세로탭 맨 아래 버튼으로 언제든 바꿀 수 있습니다.</p>
          {/if}
        {:else}
        <h4>탭 표시 방식</h4>
        <div class="cards three">
          <button class="card" class:active={v.tabStyle === 'tabs'} onclick={() => (v.tabStyle = 'tabs' as TabStyle)}>
            <strong>가로 탭</strong><span>탭을 한 줄로 나열</span>
          </button>
          <button class="card" class:active={v.tabStyle === 'list'} onclick={() => (v.tabStyle = 'list' as TabStyle)}>
            <strong>목록</strong><span>클릭하면 세로 목록</span>
          </button>
          <button class="card" class:active={v.tabStyle === 'auto'} onclick={() => (v.tabStyle = 'auto' as TabStyle)}>
            <strong>자동</strong><span>넘칠 때만 목록</span>
          </button>
        </div>
        {/if}

      {:else if step === 'options'}
        <h4>YOLO 모드</h4>
        <p class="desc">켜면 CLI가 명령 실행·파일 수정 확인을 묻지 않고 자동으로 진행합니다.</p>
        {#each YOLO_TOOLS.filter((t) => installed.includes(t)) as t (t)}
          <label class="toggle">
            <input type="checkbox" checked={!!v.yolo[t]} onchange={(e) => (v.yolo = { ...v.yolo, [t]: (e.target as HTMLInputElement).checked })} />
            <span class="dot" style:background={TOOL_COLORS[t]}></span>{TOOL_LABELS[t]}
          </label>
          {#if v.yolo[t]}<p class="warn">⚠ {TOOL_LABELS[t]}의 모든 명령이 확인 없이 실행됩니다. 신뢰할 수 있는 환경에서만 켜세요.</p>{/if}
        {:else}
          <p class="desc-faint">YOLO 모드를 지원하는 CLI(Claude·Codex·Antigravity)가 설치되어 있지 않습니다.</p>
        {/each}

        <h4>시작과 복원</h4>
        <label class="toggle">
          <input type="checkbox" bind:checked={v.autoUpdateCli} />시작 시 CLI 자동 업데이트
        </label>
        <p class="desc-faint">
          앱을 켤 때 새 버전이 있으면 탭을 열기 전에 업데이트합니다. npm으로 설치한 CLI만 대상이며,
          PC 전체에 설치된 CLI라 터미널에서 쓰는 CLI도 함께 바뀝니다. 다른 설치 프로그램으로 설치한 CLI는 스스로 업데이트하므로 건드리지 않습니다.
        </p>
        <label class="toggle">
          <input type="checkbox" bind:checked={v.autoRestore} />앱을 다시 켜면 이전 탭 자동 복원
        </label>
        {#if hostApp}
          <label class="toggle">
            <input type="checkbox" bind:checked={v.runAsAdmin} />관리자 권한으로 실행
          </label>
          {#if v.runAsAdmin}
            <p class="warn">
              ⚠ 다음 실행부터 적용되며 실행할 때마다 Windows 확인 창(UAC)이 뜹니다.
              관리자 실행 중에는 탐색기에서 끌어다 놓기가 막힙니다. 꼭 필요할 때만 켜세요.
            </p>
          {:else}
            <p class="desc-faint">모든 탭이 관리자 권한을 가져야 할 때만 켜세요(디스크 검사 등).</p>
          {/if}
        {/if}

      {:else}
        <h4>{mode === 'first' ? '준비가 끝났습니다' : '변경 내용 확인'}</h4>
        {#if mode === 'first'}
          <p class="desc">설치된 CLI: {shownInstalled.map((t) => TOOL_LABELS[t]).join(', ')}</p>
          <p class="desc">
            화면 {groups ? `${SCREEN_STYLE_LABEL.groups}${v.groupRailCollapsed ? '(접어 둠)' : ''}` : `${SCREEN_STYLE_LABEL.panes} ${LAYOUT_LABELS[v.layoutMode]}`} ·
            {v.paneMode === 'cli' ? 'CLI 모드' : 'Free 모드'} ·
            YOLO {yoloOn.length > 0 ? `켜짐(${yoloOn.join(', ')})` : '꺼짐'} ·
            시작 시 CLI 자동 업데이트 {v.autoUpdateCli ? '켜짐' : '꺼짐'} · 탭 자동 복원 {v.autoRestore ? '켜짐' : '꺼짐'}
          </p>
          {#if groups}
            <p class="desc">
              시작한 뒤 왼쪽 세로탭의 <strong>＋</strong>로 그룹을 만들고, 그룹의 빈 영역에서 이미 작업 중인 프로젝트 폴더를 열거나 새 탭을 만들 수 있습니다.
            </p>
          {:else}
          <p class="desc">
            시작한 뒤 빈 영역의 버튼이나 탭 줄의 <strong>+ ▾</strong> 메뉴에서 이미 작업 중인 프로젝트 폴더를 열거나 새 프로젝트를 만들 수 있습니다.
          </p>
          {/if}
          <p class="desc">모든 항목은 나중에 설정에서 바꿀 수 있고, 설정 › 일반의 "첫 설정 안내 다시 보기"로 이 안내를 다시 열 수 있습니다.</p>
        {:else if changes.length === 0}
          <p class="desc">바뀌는 설정이 없습니다.</p>
        {:else}
          <ul class="changes">
            {#each changes as c (c)}<li class:hot={c.startsWith('데이터 폴더')}>{c}</li>{/each}
          </ul>
        {/if}
      {/if}

      {#if error}<p class="error">{error}</p>{/if}
    </div>

    <footer>
      {#if stepIdx > 0}
        <button class="ghost" onclick={back} disabled={busy || !!installing}>이전</button>
      {/if}
      <span class="spacer"></span>
      {#if canSkipRest}
        <button class="ghost" onclick={skipRest}
                title="화면 구성과 주요 옵션은 지금 값(기본값)으로 두고 마지막 단계로 갑니다. 나중에 설정에서 바꿀 수 있습니다.">
          나머지는 기본값으로
        </button>
      {/if}
      {#if step === 'done'}
        <button class="primary" onclick={finish} disabled={busy}>
          {busy ? '저장 중…' : mode === 'first' ? '시작하기' : '적용'}
        </button>
      {:else}
        <button class="primary" onclick={next} disabled={!canNext}>{busy ? '저장 중…' : '다음'}</button>
      {/if}
    </footer>
  </div>
</div>

{#if pickerOpen}
  <FolderPickerModal
    initial={v.dataPath || undefined}
    onConfirm={(p) => { v.dataPath = p; pickerOpen = false; }}
    onCancel={() => (pickerOpen = false)}
  />
{/if}

{#if guideTool}
  <ToolInstallModal tool={guideTool} onClose={() => { guideTool = null; void checkClis(); }} />
{/if}

{#if confirmDataPath}
  <DataPathChangeConfirm
    from={before.dataPath}
    to={v.dataPath.trim()}
    onConfirm={() => void save()}
    onCancel={() => (confirmDataPath = false)}
  />
{/if}

<style>
  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.85); display: grid; place-items: center; z-index: 70; }
  .modal {
    background: #252526; color: #ddd; border: 1px solid #3a3a3a; border-radius: 8px;
    width: min(620px, calc(100vw - 32px)); max-height: calc(100vh - 32px);
    display: flex; flex-direction: column;
  }
  header { display: flex; align-items: center; padding: 1rem 1.4rem 0.4rem; }
  h3 { margin: 0; font-size: 1.1rem; flex: 1; }
  .close { background: none; border: 0; color: #aaa; font-size: 1.4rem; cursor: pointer; padding: 0 0.3rem; }
  .steps { list-style: none; display: flex; gap: 4px; margin: 0.4rem 1.4rem 0; padding: 0; flex-wrap: wrap; }
  .steps li { display: flex; align-items: center; gap: 5px; font-size: 0.78rem; color: #777; padding: 3px 8px 3px 3px; border-radius: 12px; }
  .steps li span { display: inline-grid; place-items: center; width: 18px; height: 18px; border-radius: 50%; background: #3a3a3a; font-size: 0.7rem; }
  .steps li.active { color: #fff; background: #333; }
  .steps li.active span { background: #4080ff; color: #fff; }
  .steps li.done { color: #aaa; }
  .steps li.done span { background: #2e6b3a; color: #fff; }
  .body { padding: 0.6rem 1.4rem 0.4rem; overflow-y: auto; min-height: 280px; }
  h4 { margin: 0.9rem 0 0.35rem; font-size: 0.92rem; color: #fff; }
  h4:first-child { margin-top: 0.4rem; }
  .desc { margin: 0 0 0.6rem; color: #aaa; font-size: 0.84rem; line-height: 1.5; }
  .desc-faint { margin: 0.2rem 0 0.4rem; color: #888; font-size: 0.78rem; line-height: 1.45; }
  .desc code { font-family: Consolas, 'Cascadia Mono', monospace; background: #1e1e1e; padding: 0 4px; border-radius: 3px; color: #d4d4d4; }
  .desc strong { color: #ddd; }
  .path-row { display: flex; gap: 6px; }
  input:not([type]) {
    flex: 1; min-width: 0; padding: 0.5rem; background: #1e1e1e; border: 1px solid #444; color: #ddd; border-radius: 4px;
  }
  .caution {
    margin: 0.6rem 0; padding: 0.55rem 0.7rem; border: 1px solid #7a5a1e; background: #3a2f1a;
    color: #f0d090; border-radius: 4px; font-size: 0.82rem; line-height: 1.5;
  }
  .row-head { display: flex; align-items: center; justify-content: space-between; }
  .cli-list { display: grid; gap: 4px; margin-top: 0.4rem; }
  .cli-row { display: flex; align-items: center; gap: 8px; padding: 0.45rem 0.6rem; background: #1e1e1e; border-radius: 4px; min-height: 30px; }
  .dot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; display: inline-block; }
  .name { width: 7.5em; flex-shrink: 0; }
  .state { font-size: 0.82rem; }
  .state.ok { color: #6fcf7f; }
  .state.muted { color: #888; }
  .state.busy { color: #9cc4ff; display: inline-flex; align-items: center; gap: 6px; }
  .spin { width: 11px; height: 11px; border: 2px solid #4080ff55; border-top-color: #4080ff; border-radius: 50%; animation: spin 0.8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .row-actions { margin-left: auto; display: flex; gap: 6px; }
  .node-box { margin: 0.2rem 0 0.7rem; padding: 0.35rem; border: 1px solid #333; border-radius: 5px; }
  .node-box.missing { border-color: #7a5a1e; background: #2b2518; }
  .node-row { background: transparent; padding: 0.25rem 0.3rem; }
  .node-dot { background: #6cc24a; }
  .state.warn-state { color: #f0c060; }
  .node-note { margin: 0.1rem 0.3rem 0.35rem; color: #999; font-size: 0.78rem; line-height: 1.45; }
  .cmd-line { display: flex; align-items: center; gap: 8px; margin: 0 0.3rem 0.4rem; padding: 0.3rem 0.5rem; background: #1e1e1e; border-radius: 4px; }
  .cmd-line code { flex: 1; min-width: 0; font-family: Consolas, 'Cascadia Mono', monospace; font-size: 0.8rem; color: #d4d4d4; word-break: break-all; }
  .cards { display: grid; gap: 6px; }
  .cards.two { grid-template-columns: 1fr 1fr; }
  .cards.three { grid-template-columns: 1fr 1fr 1fr; }
  .card {
    display: flex; flex-direction: column; align-items: flex-start; gap: 2px; text-align: left;
    padding: 0.55rem 0.65rem; background: #1e1e1e; border: 1px solid #3a3a3a; border-radius: 5px; color: #ddd; cursor: pointer;
  }
  .card span { font-size: 0.75rem; color: #999; }
  .card.active { border-color: #4080ff; background: #1f2a3d; }
  .card .rec { font-style: normal; font-weight: 400; font-size: 0.75rem; color: #6fcf7f; }
  .preview { display: grid; gap: 2px; width: 36px; height: 24px; margin-bottom: 4px; }
  .preview i { background: #4a4a4a; border-radius: 1px; }
  .card.active .preview i { background: #4080ff; }
  .preview.pfour { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; }
  .preview.ptwo { grid-template-columns: 1fr 1fr; }
  .preview.psingle { grid-template-columns: 1fr; }
  .pane-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 10px; margin-top: 6px; }
  .pane-row { display: flex; align-items: center; gap: 6px; font-size: 0.82rem; }
  .pane-name { width: 5.5em; color: #bbb; white-space: nowrap; }
  select { flex: 1; min-width: 0; background: #1e1e1e; color: #ddd; border: 1px solid #444; border-radius: 4px; padding: 3px 4px; }
  .toggle { display: flex; align-items: center; gap: 8px; font-size: 0.86rem; padding: 3px 0; cursor: pointer; }
  .warn { margin: 0.1rem 0 0.5rem 1.6rem; color: #ff9b80; font-size: 0.78rem; line-height: 1.45; }
  .changes { margin: 0; padding-left: 1.2rem; font-size: 0.86rem; line-height: 1.7; }
  .changes li.hot { color: #f0c060; font-weight: 600; }
  .error { color: #ff6060; font-size: 0.84rem; margin: 0.6rem 0 0; }
  .small-err { margin: 0 0 0.2rem 0.6rem; font-size: 0.78rem; }
  footer { display: flex; gap: 8px; padding: 0.8rem 1.4rem 1rem; border-top: 1px solid #333; }
  .spacer { flex: 1; }
  button { padding: 0.5rem 1rem; border: 0; border-radius: 4px; cursor: pointer; background: #3a3a3a; color: #ddd; }
  button.primary { background: #4080ff; color: #fff; }
  button.ghost { background: #333; }
  button.small { padding: 0.25rem 0.6rem; font-size: 0.78rem; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  @media (max-width: 520px) {
    .cards.three, .cards.two, .pane-grid { grid-template-columns: 1fr; }
  }
</style>
