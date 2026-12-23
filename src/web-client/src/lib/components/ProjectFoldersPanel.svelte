<script lang="ts">
  import { onMount } from 'svelte';
  import { HttpClient } from '../api/httpClient';
  import type { ProjectFolder, ProjectFoldersResponse, Tool } from '../api/types';
  import { TOOL_COLORS, TOOL_LABELS } from '../constants';
  import { sessionsStore } from '../stores/sessionsStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';

  /**
   * Settings › 프로젝트 폴더. Lists `<dataPath>/<cli>/<name>` folders per CLI
   * so the user can open and delete old ones themselves — the app never
   * deletes here. Empty folders (no files anywhere inside) are hidden by
   * default. Rescans when the window regains focus, so folders deleted in
   * Explorer drop out on return.
   */

  const client = new HttpClient();

  type SortKey = 'name' | 'oldest' | 'newest';

  let data = $state<ProjectFoldersResponse | null>(null);
  let scanning = $state(false);
  let error = $state<string | null>(null);
  let hideEmpty = $state(true);
  let sort = $state<SortKey>('oldest');
  let collapsed = $state<Record<string, boolean>>({});

  const norm = (p: string): string => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

  /** Folders a tab is currently using — deleting these would break the tab. */
  let inUse = $derived(new Set(
    sessionsStore.sessions.filter((s) => s.status !== 'exited').map((s) => norm(s.cwd)),
  ));

  let total = $derived(data?.groups.reduce((n, g) => n + g.folders.length, 0) ?? 0);
  let emptyCount = $derived(data?.groups.reduce((n, g) => n + g.folders.filter((f) => f.files === 0).length, 0) ?? 0);

  let view = $derived((data?.groups ?? []).map((g) => {
    const folders = g.folders.filter((f) => !hideEmpty || f.files > 0);
    folders.sort(sort === 'name'
      ? (a, b) => a.name.localeCompare(b.name)
      : sort === 'oldest'
        ? (a, b) => a.lastModified - b.lastModified
        : (a, b) => b.lastModified - a.lastModified);
    return { tool: g.tool, folders, all: g.folders.length };
  }).filter((g) => g.folders.length > 0));

  async function scan(): Promise<void> {
    if (scanning) return;
    scanning = true;
    try {
      data = await client.listProjectFolders();
      error = null;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      scanning = false;
    }
  }

  async function open(f: ProjectFolder): Promise<void> {
    try { await client.openProjectFolder(f.path); }
    catch (err) { toastStore.show(`폴더 열기 실패: ${err instanceof Error ? err.message : String(err)}`); }
  }

  function label(tool: string): string {
    return TOOL_LABELS[tool as Tool] ?? tool;
  }
  function color(tool: string): string {
    return TOOL_COLORS[tool as Tool] ?? '#888';
  }

  function size(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB'];
    let v = bytes / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
  }

  function date(ms: number): string {
    if (!ms) return '-';
    const d = new Date(ms);
    const p = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  onMount(() => {
    void scan();
    const onFocus = (): void => { void scan(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  });
</script>

<section>
  <h4>프로젝트 폴더</h4>
  <p class="desc">새 프로젝트로 만든 폴더 · 앱은 지우지 않으니 <strong>열기</strong>로 확인 후 직접 정리하세요</p>
  {#if data}<p class="root" title={data.root}>{data.root}</p>{/if}

  <div class="bar">
    <button class="scan" onclick={scan} disabled={scanning}>{scanning ? '스캔 중…' : '다시 스캔'}</button>
    <label class="chk"><input type="checkbox" bind:checked={hideEmpty} /> 빈 폴더 제외</label>
    <select bind:value={sort} aria-label="정렬">
      <option value="oldest">오래된 순</option>
      <option value="newest">최근 순</option>
      <option value="name">이름 순</option>
    </select>
    {#if data}
      <span class="summary">
        {`총 ${total}개`}{emptyCount > 0 ? ` · 빈 폴더 ${emptyCount}개${hideEmpty ? ' 숨김' : ''}` : ''}
      </span>
    {/if}
  </div>

  {#if error}
    <p class="err">스캔 실패: {error}</p>
  {:else if data && view.length === 0}
    <p class="none">{total === 0 ? '프로젝트 폴더가 없습니다.' : '내용이 있는 폴더가 없습니다.'}</p>
  {/if}

  {#each view as g (g.tool)}
    <div class="group" style:--tc={color(g.tool)}>
      <button class="ghead" onclick={() => (collapsed[g.tool] = !collapsed[g.tool])} aria-expanded={!collapsed[g.tool]}>
        <span class="caret">{collapsed[g.tool] ? '▸' : '▾'}</span>
        <span class="dot"></span>
        <span class="gname">{label(g.tool)}</span>
        <span class="gcount">{g.folders.length}{g.folders.length !== g.all ? ` / ${g.all}` : ''}</span>
      </button>
      {#if !collapsed[g.tool]}
        <ul>
          {#each g.folders as f (f.path)}
            <li class:empty={f.files === 0}>
              <div class="info">
                <span class="fname" title={f.path}>{f.name}</span>
                {#if inUse.has(norm(f.path))}<span class="badge" title="열린 탭이 이 폴더를 쓰고 있습니다">사용 중</span>{/if}
                <span class="meta">
                  {#if f.files === 0}빈 폴더{:else}파일 {f.files}{f.truncated ? '+' : ''}개 · {size(f.bytes)}{f.truncated ? '+' : ''}{/if}
                  · {date(f.lastModified)}
                </span>
              </div>
              <button class="open" onclick={() => open(f)}>열기</button>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/each}
</section>

<style>
  section { padding: 0.85rem 0; }
  h4 { margin: 0 0 0.3rem 0; font-size: 0.84rem; font-weight: 600; color: #e0e0e0; }
  .desc { margin: 0 0 0.3rem 0; font-size: 0.78rem; color: #8e8e8e; line-height: 1.45; }
  /* Consolas: a CJK monospace fallback draws '\' as '₩'. */
  .root { margin: 0 0 0.6rem 0; font-size: 0.74rem; color: #888; font-family: Consolas, 'Cascadia Mono', monospace;
          overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 0.6rem; }
  .scan, .open, select {
    background: #333; color: #ddd; border: 1px solid #444; border-radius: 4px;
    font-size: 0.78rem; padding: 3px 10px; cursor: pointer;
  }
  .scan:hover:not(:disabled), .open:hover { background: #3d3d3d; }
  .scan:disabled { opacity: 0.6; cursor: default; }
  select { padding: 3px 6px; }
  .chk { display: inline-flex; align-items: center; gap: 4px; font-size: 0.78rem; color: #bbb; cursor: pointer; }
  .summary { font-size: 0.74rem; color: #777; margin-left: auto; }
  .err { color: #e57373; font-size: 0.78rem; }
  .none { color: #777; font-size: 0.78rem; }
  .group { margin-bottom: 0.5rem; }
  .ghead {
    display: flex; align-items: center; gap: 6px; width: 100%;
    background: none; border: 0; border-bottom: 1px solid #2c2c2c;
    color: #ccc; padding: 4px 2px; cursor: pointer; font-size: 0.8rem; text-align: left;
  }
  .caret { width: 10px; color: #777; font-size: 0.7rem; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--tc); }
  .gname { font-weight: 600; }
  .gcount { color: #777; font-size: 0.74rem; }
  ul { list-style: none; margin: 0; padding: 0; }
  li {
    display: flex; align-items: center; gap: 8px;
    padding: 4px 4px 4px 18px; border-bottom: 1px solid #262626;
  }
  li:hover { background: #262626; }
  li.empty .fname { color: #888; }
  .info { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 8px; }
  .fname { font-size: 0.82rem; color: #ddd; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .badge {
    flex-shrink: 0; font-size: 0.66rem; color: #4fc1ff;
    border: 1px solid #2f5d7a; border-radius: 3px; padding: 0 4px;
  }
  .meta { flex-shrink: 0; margin-left: auto; font-size: 0.72rem; color: #777; white-space: nowrap; }
  .open { flex-shrink: 0; padding: 2px 10px; }
</style>
