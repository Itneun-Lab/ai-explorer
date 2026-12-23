/**
 * `{@attach toBody}`: moves the element to the end of <body> while it is
 * mounted. For dialogs a panel opens from inside an overlay with its own
 * z-index (Settings' `.overlay`, z-index 40): there they could never rise
 * above floating cards such as the 대기 전환 offer (44). Put it on a child of
 * an element Svelte owns, not on a component's top-level node, so Svelte's
 * own removal never walks siblings from the moved node.
 */
export function toBody(node: HTMLElement): () => void {
  document.body.appendChild(node);
  return () => node.remove();
}
