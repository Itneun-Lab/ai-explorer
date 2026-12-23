/** Hash routes: `#/` (list) and `#/tab/<id>` (a tab; notifications open this). */
export type Route = { kind: 'list' } | { kind: 'tab'; id: string };

export function parseRoute(hash: string): Route {
  const m = /^#\/tab\/([^/?#]+)\/?$/.exec(hash);
  if (!m) return { kind: 'list' };
  try {
    const id = decodeURIComponent(m[1]!);
    return id ? { kind: 'tab', id } : { kind: 'list' };
  } catch {
    return { kind: 'list' };
  }
}

/** `#/pair/<6 digits>` (the desktop's QR): the code to prefill, or null. parseRoute treats it as the list. */
export function pairCodeFromHash(hash: string): string | null {
  const m = /^#\/pair\/(\d{6})\/?$/.exec(hash);
  return m ? m[1]! : null;
}

/** Drops a code from the address bar (no history entry, no reload). */
export function clearPairHash(): void {
  history.replaceState(null, '', location.pathname + location.search + '#/');
}

export function tabHref(id: string): string {
  return `#/tab/${encodeURIComponent(id)}`;
}
