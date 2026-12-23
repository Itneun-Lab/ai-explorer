<script lang="ts">
  import { NODE_INSTALL, TOOL_INSTALL, TOOL_LABELS, TOOL_COLORS } from '../constants';
  import { HttpClient } from '../api/httpClient';
  import { toolAvailabilityStore } from '../stores/toolAvailabilityStore.svelte';
  import { toastStore } from '../stores/toastStore.svelte';
  import type { Tool, ToolPrereqs } from '../api/types';
  import { openExternal } from '../openExternal';

  let { tool, onClose }: { tool: Tool; onClose: () => void } = $props();

  const info = $derived(TOOL_INSTALL[tool]);
  let copied = $state<string | null>(null);

  // 사전 설치: the npm commands need Node.js. null = not checked yet (the
  // guide then shows as before rather than flashing a step 1).
  const client = new HttpClient();
  let prereqs = $state<ToolPrereqs | null>(null);
  const usesNpm = $derived(!!info?.commands.some((c) => c.kind === 'npm'));
  const needsNode = $derived(usesNpm && prereqs !== null && !prereqs.npm);
  $effect(() => {
    void tool;
    client.getToolPrereqs(false).then((p) => { prereqs = p; }, () => { /* leave unknown */ });
  });

  function copy(line: string): void {
    void navigator.clipboard.writeText(line).then(() => {
      copied = line;
      setTimeout(() => { if (copied === line) copied = null; }, 1500);
    }).catch(() => {
      toastStore.show('클립보드 복사 실패');
    });
  }

  function openDocs(): void {
    if (info?.url) openExternal(info.url);
  }

  function openNodeDownload(): void {
    openExternal(NODE_INSTALL.url);
  }

  async function refreshAndClose(): Promise<void> {
    const hadNode = !needsNode;
    await toolAvailabilityStore.refresh();
    if (toolAvailabilityStore.isAvailable(tool)) {
      toastStore.show(`${TOOL_LABELS[tool]} 설치 확인됨`);
      onClose();
      return;
    }
    if (usesNpm) {
      try { prereqs = await client.getToolPrereqs(true); } catch { /* keep last */ }
      // Node.js just arrived: stay open on step 2 instead of closing.
      if (!hadNode && prereqs?.npm) {
        toastStore.show('Node.js(npm) 설치 확인됨 — 이제 CLI를 설치하세요');
        return;
      }
      if (needsNode) {
        toastStore.show('아직 npm을 찾을 수 없습니다. Node.js 설치가 끝났는지 확인하세요');
        return;
      }
    }
    onClose();
  }

  function onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); }
  }

  const kindLabel: Record<string, string> = {
    powershell: 'PowerShell',
    cmd: 'cmd.exe',
    npm: 'Node (npm)',
  };
</script>

<svelte:window onkeydown={onKey} />

<div class="overlay" onclick={onClose} role="presentation">
  <div class="modal" onclick={(e) => e.stopPropagation()} role="dialog" aria-label="설치 안내">
    <header>
      <span class="dot" style:background={TOOL_COLORS[tool]}></span>
      <h3>{info?.label ?? TOOL_LABELS[tool]} 가 설치되어 있지 않습니다</h3>
    </header>

    <p class="lead">
      이 도구는 PATH에서 찾을 수 없습니다. 아래 명령 중 하나로 설치한 뒤
      <strong>"설치 확인"</strong>을 눌러주세요. 또는 공식 문서를 참고하세요.
    </p>

    {#if needsNode}
      <section class="prereq">
        <h4><span class="step">1</span> 사전 설치: Node.js (npm 포함)</h4>
        <p class="sub">
          이 PC에서 <code>npm</code>을 찾을 수 없습니다. 아래 npm 설치 명령은 Node.js가 있어야 동작합니다.
          {#if prereqs?.winget}
            PowerShell에서 아래 명령을 실행하거나 공식 사이트에서 LTS 설치 파일을 받으세요.
          {:else}
            winget이 없으니 공식 사이트에서 LTS 설치 파일을 받아 설치하세요.
          {/if}
        </p>
        {#if prereqs?.winget}
          <ul class="cmds">
            <li>
              <span class="kind">PowerShell</span>
              <code>{NODE_INSTALL.winget}</code>
              <button class="copy" onclick={() => copy(NODE_INSTALL.winget)}>
                {copied === NODE_INSTALL.winget ? '복사됨' : '복사'}
              </button>
            </li>
          </ul>
        {/if}
        <div class="prereq-actions">
          <button onclick={openNodeDownload}>Node.js 다운로드 페이지</button>
          <span class="sub">설치 후 <strong>설치 확인</strong>을 누르면 다음 단계로 넘어갑니다.</span>
        </div>
      </section>
      <h4 class="step-title"><span class="step">2</span> {info?.label ?? TOOL_LABELS[tool]} 설치</h4>
    {/if}

    {#if info}
      <ul class="cmds">
        {#each info.commands as cmd}
          <li class:blocked={needsNode && cmd.kind === 'npm'}>
            <span class="kind">{kindLabel[cmd.kind] ?? cmd.kind}</span>
            <code>{cmd.line}</code>
            <button class="copy" onclick={() => copy(cmd.line)}>
              {copied === cmd.line ? '복사됨' : '복사'}
            </button>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="muted">자동 설치 안내가 없는 도구입니다. 공식 문서를 확인하세요.</p>
    {/if}

    <div class="actions">
      {#if info?.url}
        <button onclick={openDocs}>공식 문서 열기</button>
      {/if}
      <button class="primary" onclick={refreshAndClose}>설치 확인</button>
      <button onclick={onClose}>닫기</button>
    </div>
  </div>
</div>

<style>
  /* 75: above the setup guide (70) that opens it, below the folder picker (80). */
  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.65); display: grid; place-items: center; z-index: 75; }
  .modal {
    background: #2a2a2a; color: #ddd; padding: 1.4rem 1.5rem; border-radius: 8px;
    min-width: 480px; max-width: 600px; box-shadow: 0 18px 48px rgba(0,0,0,0.6);
  }
  header { display: flex; align-items: center; gap: 0.55rem; margin-bottom: 0.6rem; }
  .dot { width: 10px; height: 10px; border-radius: 50%; flex-shrink: 0; }
  h3 { margin: 0; font-size: 1rem; }
  .lead { margin: 0 0 0.9rem 0; color: #bbb; font-size: 0.85rem; line-height: 1.4; }
  .muted { color: #888; font-size: 0.85rem; }
  ul.cmds { list-style: none; padding: 0; margin: 0 0 1rem 0; display: flex; flex-direction: column; gap: 0.4rem; }
  ul.cmds li {
    display: grid; grid-template-columns: auto 1fr auto; gap: 0.5rem;
    align-items: center;
    background: #1e1e1e; border: 1px solid #333; border-radius: 4px;
    padding: 0.35rem 0.55rem;
  }
  .kind {
    font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.05em;
    color: #999; min-width: 78px;
  }
  code {
    font-family: 'Cascadia Code','Consolas',monospace;
    font-size: 0.82rem; color: #d4d4d4;
    word-break: break-all;
  }
  .copy {
    background: transparent; border: 1px solid #444; color: #aaa;
    padding: 0.2rem 0.55rem; border-radius: 3px; font-size: 0.75rem; cursor: pointer;
  }
  .copy:hover { background: #353535; color: #ddd; }
  .prereq {
    background: rgba(255, 160, 103, 0.07); border: 1px solid rgba(255, 160, 103, 0.35);
    border-radius: 6px; padding: 0.7rem 0.8rem; margin-bottom: 0.9rem;
  }
  .prereq ul.cmds { margin-bottom: 0.6rem; }
  h4 { margin: 0 0 0.4rem 0; font-size: 0.88rem; display: flex; align-items: center; gap: 0.45rem; }
  .step-title { margin-bottom: 0.5rem; }
  .step {
    display: inline-grid; place-items: center; width: 18px; height: 18px; border-radius: 50%;
    background: #4080ff; color: #fff; font-size: 0.7rem; font-weight: 700; flex-shrink: 0;
  }
  .sub { margin: 0 0 0.6rem 0; color: #aaa; font-size: 0.78rem; line-height: 1.45; }
  .prereq-actions { display: flex; align-items: center; gap: 0.7rem; }
  .prereq-actions .sub { margin: 0; }
  .prereq-actions button {
    padding: 0.3rem 0.7rem; border: 1px solid #555; border-radius: 4px; cursor: pointer;
    background: #333; color: #ddd; font-size: 0.78rem; flex-shrink: 0;
  }
  .prereq-actions button:hover { background: #3d3d3d; }
  /* npm lines wait for step 1; native installers (PowerShell) stay usable. */
  ul.cmds li.blocked { opacity: 0.45; }
  .actions { display: flex; gap: 8px; justify-content: flex-end; }
  .actions button {
    padding: 0.4rem 0.85rem; border: 0; border-radius: 4px; cursor: pointer;
    background: #3a3a3a; color: #ddd; font-size: 0.85rem;
  }
  .actions button.primary { background: #4080ff; color: white; }
  .actions button:hover { background: #4a4a4a; }
  .actions button.primary:hover { background: #4f8fff; }
</style>
