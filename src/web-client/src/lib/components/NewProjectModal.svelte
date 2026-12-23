<script lang="ts">
  import { SUPPORTED_TOOLS, TOOL_COLORS, TOOL_LABELS, offeredTools } from '../constants';
  import type { Tool } from '../api/types';

  let { initialTool = 'claude', lockTool = false, onConfirm, onCancel }:
    { initialTool?: Tool;
      /** When true, hides the tool selector and locks tool to initialTool. */
      lockTool?: boolean;
      onConfirm: (tool: Tool, name: string) => void;
      onCancel: () => void; } = $props();

  let tool = $state<Tool>(initialTool);
  let name = $state('');
  let inputEl: HTMLInputElement | undefined = $state(undefined);

  $effect(() => { inputEl?.focus(); inputEl?.select(); });

  function submit(): void {
    const trimmed = name.trim();
    if (trimmed.length === 0) return;
    onConfirm(tool, trimmed);
  }

  function onKey(e: KeyboardEvent): void {
    if (e.key === 'Enter') { e.preventDefault(); submit(); }
    else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
  }
</script>

<div class="overlay" onclick={onCancel} role="presentation">
  <div class="modal" onclick={(e) => e.stopPropagation()} role="dialog" aria-label="새 프로젝트">
    <h3>
      {#if lockTool}
        <span class="title-dot" style:background={TOOL_COLORS[tool]}></span>
        <span class="title-tool">{TOOL_LABELS[tool].toUpperCase()}</span>
        <span class="title-sep">·</span>
      {/if}
      새 프로젝트
    </h3>

    {#if !lockTool}
      <div class="field">
        <label class="lbl">툴</label>
        <div class="tool-row">
          {#each offeredTools(SUPPORTED_TOOLS, initialTool) as t}
            <button
              type="button"
              class="tool"
              class:active={tool === t}
              onclick={() => (tool = t)}
              style:--c={TOOL_COLORS[t]}
            >
              <span class="dot"></span>{TOOL_LABELS[t]}
            </button>
          {/each}
        </div>
      </div>
    {/if}

    <div class="field">
      <label class="lbl" for="np-name">이름</label>
      <input id="np-name" bind:this={inputEl} bind:value={name} placeholder="my-app" onkeydown={onKey} />
    </div>

    <div class="actions">
      <button class="primary" onclick={submit} disabled={name.trim().length === 0}>확인</button>
      <button onclick={onCancel}>취소</button>
    </div>
  </div>
</div>

<style>
  .overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.65);
             display: grid; place-items: center; z-index: 50; }
  .modal { background: #2a2a2a; color: #ddd; padding: 1.25rem 1.5rem 1rem;
           border-radius: 8px; min-width: 420px; max-width: 90vw; }
  h3 { margin: 0 0 1rem 0; font-size: 1rem; display: flex; align-items: center; gap: 6px; }
  .title-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; }
  .title-tool { font-size: 0.78rem; font-weight: 700; letter-spacing: 0.5px; color: #ddd; }
  .title-sep { color: #555; }
  .field { margin-bottom: 0.9rem; }
  .lbl { display: block; font-size: 0.75rem; text-transform: uppercase;
         letter-spacing: 1px; color: #888; margin-bottom: 0.4rem; }
  .tool-row { display: flex; gap: 4px; flex-wrap: wrap; }
  .tool {
    display: inline-flex; align-items: center; gap: 6px;
    background: #1e1e1e; border: 1px solid #444; border-radius: 4px;
    color: #bbb; padding: 4px 10px; font-size: 0.82rem; cursor: pointer;
  }
  .tool:hover { background: #252525; color: #ddd; }
  .tool.active { background: #4080ff; border-color: #4080ff; color: white; }
  .tool .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--c, #888); }
  .tool.active .dot { background: white; }
  input {
    width: 100%; padding: 0.5rem 0.6rem; background: #1e1e1e;
    border: 1px solid #444; color: #ddd; border-radius: 4px;
    font-size: 0.92rem;
  }
  input:focus { outline: none; border-color: #4080ff; }
  .actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 0.6rem; }
  button:not(.tool) { padding: 0.4rem 0.9rem; border: 0; border-radius: 4px;
                      cursor: pointer; background: #3a3a3a; color: #ddd; font-size: 0.88rem; }
  button.primary { background: #4080ff; color: white; }
  button.primary:disabled { opacity: 0.5; cursor: not-allowed; }
</style>
