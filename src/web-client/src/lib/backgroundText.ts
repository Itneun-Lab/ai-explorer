import type { BackgroundInfo, WorkInfo } from './api/types';

/** An unfinished stop as a background mark, for the seconds until the
 *  daemon's own (it wants a process seen on two scans); null otherwise. */
export function unfinishedMark(w: WorkInfo | null): BackgroundInfo | null {
  if (!w?.unfinished) return null;
  return { names: [], ...(w.background ? { shells: w.background } : {}), ...(w.agents ? { agents: w.agents } : {}) };
}

/** Hover text of the background mark: what the daemon knows, in one block. */
export function backgroundTitle(b: BackgroundInfo): string {
  const lines = ['출력 없이 백그라운드에서 실행 중'];
  const counts: string[] = [];
  if (b.shells) counts.push(`셸 ${b.shells}개`);
  if (b.agents) counts.push(`에이전트 ${b.agents}개`);
  if (b.tasks) counts.push(`작업 ${b.tasks}개`);
  if (counts.length > 0) lines.push(counts.join(' · '));
  if (b.names.length > 0) lines.push(b.names.join(', '));
  return lines.join('\n');
}
