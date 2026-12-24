<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { HttpClient } from '../api/httpClient';
  import type { FsEntry } from '../api/types';
  import { hostPickFolder, saveLastPick, startFolder } from '../folderPicker';

  let { initial, onConfirm, onCancel }:
    { initial?: string | undefined;
      onConfirm: (path: string) => void;
      onCancel: () => void; } = $props();

  const client = new HttpClient();

  // Inside the Electron app the Windows folder dialog is used and this modal
  // draws nothing but a dim backdrop. Without the host API (remote web, dev
  // HTTP, tests), or with AIE_NATIVE_FOLDER_PICKER=0 (host answers undefined),
  // the in-app picker below is shown as before.
  const hostPick = hostPickFolder();
  let showInApp = $state<boolean>(hostPick === null);
  let destroyed = false;
  onDestroy(() => { destroyed = true; });

  let currentPath = $state<string>('');
  let parent = $state<string | null>(null);
  let entries = $state<FsEntry[]>([]);
  let drives = $state<string[]>([]);
  let home = $state<string>('');
  /** Path shown in the input. May lead/lag `currentPath` while user types. */
  let typed = $state<string>(initial ?? '');
  let error = $state<string>('');
  let loading = $state<boolean>(false);

  /** Browser-style history of visited folders (뒤로 / 앞으로). */
  let backStack = $state<string[]>([]);
  let forwardStack = $state<string[]>([]);

  /** `push`: a normal move — the folder we leave goes on the back stack and
   *  the forward stack is dropped. `history`: back/forward, stacks are
   *  handled by the caller. Stacks only change when the folder loaded. */
  async function load(path?: string, mode: 'push' | 'history' = 'push'): Promise<boolean> {
    loading = true;
    error = '';
    const from = currentPath;
    try {
      const r = await client.fsList(path);
      if (mode === 'push' && from && r.path !== from) {
        backStack = [...backStack, from];
        forwardStack = [];
      }
      currentPath = r.path;
      parent = r.parent;
      entries = r.entries;
      drives = r.drives ?? [];
      if (!home) home = r.home;
      if (r.path) typed = r.path;
      return true;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      return false;
    } finally {
      loading = false;
    }
  }

  async function goBack(): Promise<void> {
    const target = backStack.at(-1);
    if (target === undefined || loading) return;
    const from = currentPath;
    if (await load(target, 'history')) {
      backStack = backStack.slice(0, -1);
      if (from) forwardStack = [...forwardStack, from];
    }
  }

  async function goForward(): Promise<void> {
    const target = forwardStack.at(-1);
    if (target === undefined || loading) return;
    const from = currentPath;
    if (await load(target, 'history')) {
      forwardStack = forwardStack.slice(0, -1);
      if (from) backStack = [...backStack, from];
    }
  }

  /** The remembered last-pick parent may be gone: then start at the roots
   *  instead of showing an error. A given `initial` keeps its error. */
  async function loadStart(start: string | undefined): Promise<void> {
    if (await load(start)) return;
    if (start && start !== initial?.trim()) await load(undefined);
  }

  onMount(() => {
    const start = startFolder(initial);
    if (!hostPick) { void loadStart(start); return; }
    void (async () => {
      let picked: string | null | undefined;
      try { picked = await hostPick(start); } catch { picked = undefined; }
      if (destroyed) return;
      if (picked === undefined) { showInApp = true; void loadStart(start); return; }
      if (picked === null) { onCancel(); return; }
      saveLastPick(picked);
      onConfirm(picked);
    })();
  });

  function onKey(e: KeyboardEvent): void {
    if (!showInApp) return;
    if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
    else if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); void goBack(); }
    else if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); void goForward(); }
  }

  /** Mouse side buttons: 3 = 뒤로, 4 = 앞으로. mousedown is swallowed so the
   *  press doesn't also act as a page navigation. */
  function onMouseDown(e: MouseEvent): void {
    if (!showInApp) return;
    if (e.button === 3 || e.button === 4) e.preventDefault();
  }
  function onMouseUp(e: MouseEvent): void {
    if (!showInApp) return;
    if (e.button === 3) { e.preventDefault(); void goBack(); }
    else if (e.button === 4) { e.preventDefault(); void goForward(); }
  }

  function confirm(): void {
    const final = typed.trim();
    if (!final) return;
    saveLastPick(final);
    onConfirm(final);
  }

  /** Breadcrumb: split current path into clickable segments. */
  function crumbs(path: string): { label: string; target: string }[] {
    if (!path) return [];
    // Windows: "D:\\github\\foo" → ["D:\\", "D:\\github", "D:\\github\\foo"]
    // POSIX:   "/home/user/foo" → ["/", "/home", "/home/user", "/home/user/foo"]
    const isWin = /^[A-Za-z]:\\/.test(path) || path.includes('\\');
    const sep = isWin ? '\\' : '/';
    const parts = path.split(sep).filter((p, i) => i === 0 || p.length > 0);
    const out: { label: string; target: string }[] = [];
    let acc = '';
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i] ?? '';
      if (i === 0) {
        acc = isWin ? `${p}${sep}` : (p === '' ? '/' : `/${p}`);
        out.push({ label: isWin ? p : (p === '' ? '/' : p), target: acc });
      } else {
        acc = acc.endsWith(sep) ? `${acc}${p}` : `${acc}${sep}${p}`;
        out.push({ label: p, target: acc });
      }
    }
    return out;
  }
</script>

<svelte:window onkeydown={onKey} onmousedown={onMouseDown} onmouseup={onMouseUp} />

{#if !showInApp}
  <!-- Windows folder dialog is open (modal over the window): just dim the page. -->
  <div class="overlay" role="presentation"></div>
{:else}
<div class="overlay" onclick={onCancel} role="presentation">
  <div class="modal" onclick={(e) => e.stopPropagation()} role="dialog" aria-label="폴더 선택">
    <header>
      <h3>폴더 선택</h3>
      <button class="close" onclick={onCancel} aria-label="닫기">×</button>
    </header>

    <div class="path-row">
      <button class="nav" onclick={() => void goBack()} disabled={backStack.length === 0 || loading}
        title="뒤로 (Alt+←, 마우스 뒤로 버튼)" aria-label="뒤로">‹</button>
      <button class="nav" onclick={() => void goForward()} disabled={forwardStack.length === 0 || loading}
        title="앞으로 (Alt+→, 마우스 앞으로 버튼)" aria-label="앞으로">›</button>
      <input
        bind:value={typed}
        placeholder="경로 직접 입력 또는 아래에서 탐색"
        onkeydown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); void load(typed.trim()); }
        }}
      />
      <button class="go" onclick={() => void load(typed.trim())} disabled={!typed.trim()}>이동</button>
    </div>

    {#if currentPath}
      <div class="crumbs">
        {#each crumbs(currentPath) as c, i}
          {#if i > 0}<span class="sep">›</span>{/if}
          <button class="crumb" onclick={() => void load(c.target)}>{c.label}</button>
        {/each}
      </div>
    {/if}

    <div class="picker-body">
      <aside class="shortcuts">
        {#if home}
          <button class="shortcut" onclick={() => void load(home)} title={home}>
            <span class="icon">🏠</span> 홈
          </button>
        {/if}
        {#if drives.length > 0}
          <div class="shortcut-section">드라이브</div>
          {#each drives as d}
            <button class="shortcut" onclick={() => void load(d)}>
              <span class="icon">💾</span> {d}
            </button>
          {/each}
        {/if}
      </aside>

      <div class="entries">
        {#if loading}
          <div class="hint">읽는 중…</div>
        {:else if error}
          <div class="hint error">{error}</div>
        {:else if !currentPath}
          <div class="hint">왼쪽에서 시작 위치를 선택하세요.</div>
        {:else}
          {#if parent !== null}
            <button class="entry up" onclick={() => void load(parent ?? undefined)}>
              <span class="icon">↩</span> .. (상위)
            </button>
          {/if}
          {#if entries.length === 0}
            <div class="hint">하위 폴더 없음</div>
          {:else}
            {#each entries as e}
              <button class="entry" onclick={() => void load(e.path)} ondblclick={() => { typed = e.path; confirm(); }}>
                <span class="icon">📁</span> {e.name}
              </button>
            {/each}
          {/if}
        {/if}
      </div>
    </div>

    <footer>
      <span class="hint footer-hint">
        새 경로를 직접 입력하면 저장 시 자동 생성됩니다.
      </span>
      <div class="actions">
        <button onclick={onCancel}>취소</button>
        <button class="primary" onclick={confirm} disabled={!typed.trim()}>선택</button>
      </div>
    </footer>
  </div>
</div>
{/if}

<style>
  .overlay {
    position: fixed; inset: 0; background: rgba(0,0,0,0.6);
    z-index: 80; display: flex; align-items: center; justify-content: center;
    padding: 24px;
  }
  .modal {
    width: min(720px, calc(100vw - 48px));
    height: min(560px, calc(100vh - 48px));
    background: #1e1e1e; color: #ddd;
    border: 1px solid #3a3a3a; border-radius: 8px;
    box-shadow: 0 18px 48px rgba(0,0,0,0.55);
    display: flex; flex-direction: column;
    overflow: hidden;
  }
  header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 0.7rem 1rem; border-bottom: 1px solid #2c2c2c;
    flex-shrink: 0;
  }
  h3 { margin: 0; font-size: 0.95rem; }
  .close {
    background: transparent; border: 0; color: #aaa; font-size: 1.3rem;
    cursor: pointer; line-height: 1; padding: 0 0.3rem;
  }
  .close:hover { color: #ddd; }

  .path-row {
    display: flex; gap: 6px; padding: 0.6rem 1rem;
    border-bottom: 1px solid #2c2c2c;
    flex-shrink: 0;
  }
  .path-row input {
    flex: 1; padding: 0.4rem 0.6rem;
    background: #2a2a2a; border: 1px solid #444; color: #ddd;
    border-radius: 4px; font-size: 0.85rem;
    font-family: 'Cascadia Code', 'Consolas', monospace;
  }
  .path-row input:focus { outline: none; border-color: #4080ff; }
  .go {
    padding: 0.4rem 0.8rem; background: #2a2a2a; border: 1px solid #444;
    color: #ddd; border-radius: 4px; cursor: pointer; font-size: 0.82rem;
  }
  .go:hover:not(:disabled) { background: #353535; }
  .go:disabled { opacity: 0.5; cursor: default; }
  .nav {
    width: 30px; flex-shrink: 0; padding: 0;
    background: #2a2a2a; border: 1px solid #444; color: #ddd;
    border-radius: 4px; cursor: pointer; font-size: 1.1rem; line-height: 1;
  }
  .nav:hover:not(:disabled) { background: #353535; }
  .nav:disabled { opacity: 0.35; cursor: default; }

  .crumbs {
    display: flex; align-items: center; gap: 3px;
    padding: 0.4rem 1rem;
    border-bottom: 1px solid #2c2c2c;
    flex-shrink: 0; overflow-x: auto;
    white-space: nowrap; font-size: 0.78rem;
  }
  .crumb {
    background: transparent; border: 0; color: #aaa;
    padding: 2px 5px; border-radius: 3px; cursor: pointer;
    font-size: 0.78rem; font-family: inherit;
  }
  .crumb:hover { background: #2c2c2c; color: #fff; }
  .sep { color: #555; }

  .picker-body {
    flex: 1; display: flex; min-height: 0;
  }
  .shortcuts {
    width: 140px; flex-shrink: 0;
    border-right: 1px solid #2c2c2c;
    padding: 0.5rem 0.4rem;
    overflow-y: auto;
    display: flex; flex-direction: column; gap: 2px;
  }
  .shortcut-section {
    font-size: 0.68rem; text-transform: uppercase; color: #666;
    padding: 6px 6px 2px; letter-spacing: 0.5px;
  }
  .shortcut {
    display: flex; align-items: center; gap: 6px;
    background: transparent; border: 0; color: #ccc;
    padding: 5px 6px; border-radius: 3px; cursor: pointer;
    font-size: 0.82rem; text-align: left;
  }
  .shortcut:hover { background: #2c2c2c; color: #fff; }

  .entries {
    flex: 1; overflow-y: auto;
    padding: 0.4rem 0.4rem;
    display: flex; flex-direction: column; gap: 1px;
  }
  .entry {
    display: flex; align-items: center; gap: 8px;
    background: transparent; border: 0; color: #ddd;
    padding: 6px 10px; border-radius: 3px; cursor: pointer;
    font-size: 0.86rem; text-align: left;
  }
  .entry:hover { background: #2c2c2c; }
  .entry.up { color: #888; }
  .icon {
    font-size: 0.9rem; flex-shrink: 0; opacity: 0.85;
    width: 18px; text-align: center;
  }
  .hint {
    padding: 1.5rem 1rem; color: #777; text-align: center; font-size: 0.82rem;
  }
  .hint.error { color: #cf6060; }

  footer {
    display: flex; align-items: center; justify-content: space-between;
    padding: 0.6rem 1rem; border-top: 1px solid #2c2c2c;
    flex-shrink: 0; gap: 1rem;
  }
  .footer-hint { padding: 0; font-size: 0.74rem; color: #666; text-align: left; }
  .actions { display: flex; gap: 6px; flex-shrink: 0; }
  .actions button {
    padding: 0.4rem 0.9rem; border: 0; border-radius: 4px;
    cursor: pointer; background: #3a3a3a; color: #ddd; font-size: 0.85rem;
  }
  .actions button.primary { background: #4080ff; color: white; }
  .actions button.primary:hover:not(:disabled) { background: #3070ee; }
  .actions button.primary:disabled { opacity: 0.5; cursor: default; }
  .actions button:not(.primary):hover { background: #444; }
</style>
