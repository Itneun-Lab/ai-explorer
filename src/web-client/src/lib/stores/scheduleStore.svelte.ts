import { HttpClient } from '../api/httpClient';
import type { ScheduleRunView, ScheduleView } from '../api/types';

type ScheduleApi = Pick<HttpClient, 'getSchedules' | 'getScheduleRuns' | 'setScheduleEnabled' | 'runScheduleNow' | 'deleteSchedule'>;

/**
 * 탭 예약 작업: the schedules (for the top-bar panel and the tabs' clock
 * marks) and the run log (read only while the panel is open). Schedules are
 * added from a tab through the tab-schedule skill; the daemon says
 * schedules-changed after every change, and {@link changed} reloads.
 */
export class ScheduleStore {
  schedules = $state<ScheduleView[]>([]);
  runs = $state<ScheduleRunView[]>([]);
  /** Why the last load failed, cleared by the next good one. */
  error = $state<string | null>(null);
  /** The panel is open: changes reload the run log too. */
  panelOpen = $state(false);

  /** A load answered after a later one was applied is dropped. */
  private seq = 0;
  private applied = 0;
  private runsSeq = 0;
  private runsApplied = 0;

  constructor(private readonly api: ScheduleApi = new HttpClient()) {}

  async load(): Promise<void> {
    const seq = ++this.seq;
    try {
      const list = await this.api.getSchedules();
      if (seq < this.applied) return;
      this.applied = seq;
      this.schedules = list;
      this.error = null;
    } catch (err) {
      if (seq >= this.applied) this.error = err instanceof Error ? err.message : String(err);
    }
  }

  async loadRuns(limit = 100): Promise<void> {
    const seq = ++this.runsSeq;
    try {
      const runs = await this.api.getScheduleRuns(limit);
      if (seq < this.runsApplied) return;
      this.runsApplied = seq;
      this.runs = runs;
    } catch (err) {
      if (seq >= this.runsApplied) this.error = err instanceof Error ? err.message : String(err);
    }
  }

  /** schedules-changed (and a new connection). */
  changed(): void {
    void this.load();
    if (this.panelOpen) void this.loadRuns();
  }

  /** The tab's schedules that are on (its clock mark). */
  activeFor(sessionId: string): ScheduleView[] {
    return this.schedules.filter((s) => s.enabled && s.target.sessionId === sessionId);
  }

  get anyEnabled(): boolean {
    return this.schedules.some((s) => s.enabled);
  }

  /** The panel's actions. Throw the daemon's sentence (HttpError) on failure;
   *  the list follows from the schedules-changed that comes back. */
  async setEnabled(id: string, enabled: boolean): Promise<void> {
    const s = await this.api.setScheduleEnabled(id, enabled);
    const i = this.schedules.findIndex((x) => x.id === id);
    if (i >= 0) this.schedules[i] = s;
  }

  async runNow(id: string): Promise<void> {
    await this.api.runScheduleNow(id);
  }

  async remove(id: string): Promise<void> {
    await this.api.deleteSchedule(id);
    this.schedules = this.schedules.filter((s) => s.id !== id);
  }
}

export const scheduleStore = new ScheduleStore();
