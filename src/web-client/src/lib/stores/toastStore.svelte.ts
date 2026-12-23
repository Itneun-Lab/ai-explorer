export class ToastStore {
  message = $state<string | null>(null);
  private timer: ReturnType<typeof setTimeout> | null = null;

  show(message: string, durationMs = 4000): void {
    this.message = message;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.message = null; this.timer = null; }, durationMs);
  }

  dismiss(): void {
    this.message = null;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }
}

export const toastStore = new ToastStore();
