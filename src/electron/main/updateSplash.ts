import { BrowserWindow } from 'electron';
import type { CliUpdateProgress } from '../../daemon/util/cliAutoUpdate';

/**
 * A small "updating…" window for the CLI update that runs at startup, before
 * the main window exists (tabs must not restore while an npm install
 * replaces a CLI's binary). Without it an install (10–60 s) looked like the
 * app failing to start. Created only when an install actually begins.
 *
 * npm reports no usable percentage, so it shows what is known instead: which
 * CLI (n/total), the phase, and the seconds spent on it, with an
 * indeterminate bar.
 */
export interface UpdateSplash {
  show(u: CliUpdateProgress): void;
  close(): void;
}

/** The same window for any start-up step. `key`: the clock restarts when it changes. */
export interface Splash {
  show(t: { title: string; detail: string; phase: string; key: string }): void;
  close(): void;
}

const PHASE: Record<CliUpdateProgress['phase'], string> = {
  install: '설치 중',
  verify: '설치 확인 중',
  reinstall: '손상 감지 — 다시 설치 중',
};

/** What the page shows for one progress update. */
export function splashText(u: CliUpdateProgress): { title: string; detail: string; phase: string } {
  const step = u.total > 1 ? ` (${u.index}/${u.total})` : '';
  return {
    title: `AI Explorer — CLI 업데이트 중${step}`,
    detail: u.from && u.to ? `${u.tool} ${u.from} → ${u.to}` : `${u.tool} 최신 버전`,
    phase: PHASE[u.phase],
  };
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;background:#1e1e1e;color:#d4d4d4;
    font:13px "Segoe UI","Malgun Gothic",sans-serif;-webkit-user-select:none;user-select:none}
  body{display:flex;flex-direction:column;justify-content:center;padding:0 22px;box-sizing:border-box;
    -webkit-app-region:drag;border:1px solid #3c3c3c}
  #t{font-size:14px;color:#fff;margin-bottom:6px}
  #d{color:#d4d4d4}
  #p{color:#9d9d9d;margin-top:3px}
  .bar{margin-top:12px;height:3px;background:#333;overflow:hidden;border-radius:2px}
  .bar i{display:block;width:35%;height:100%;background:#0e639c;animation:m 1.2s ease-in-out infinite}
  @keyframes m{0%{transform:translateX(-100%)}100%{transform:translateX(290%)}}
</style></head><body>
  <div id="t"></div><div id="d"></div><div id="p"></div>
  <div class="bar"><i></i></div>
<script>
  let phase = '', since = Date.now(), key = '';
  const paint = () => {
    const s = Math.floor((Date.now() - since) / 1000);
    document.getElementById('p').textContent = phase + ' · ' + s + '초';
  };
  window.setProgress = (u) => {
    // The clock counts per CLI: it restarts when the next one begins.
    if (u.key !== key) { key = u.key; since = Date.now(); }
    document.getElementById('t').textContent = u.title;
    document.getElementById('d').textContent = u.detail;
    phase = u.phase;
    paint();
  };
  setInterval(paint, 1000);
</script>
</body></html>`;

export function createUpdateSplash(): UpdateSplash {
  const splash = createSplash('AI Explorer — CLI 업데이트');
  return {
    show: (u) => splash.show({ ...splashText(u), key: `${u.index}:${u.tool}` }),
    close: () => splash.close(),
  };
}

export function createSplash(windowTitle: string): Splash {
  let win: BrowserWindow | null = null;
  let loaded: Promise<void> | null = null;
  return {
    show(text) {
      try {
        if (!win || win.isDestroyed()) {
          win = new BrowserWindow({
            width: 400, height: 132, frame: false, resizable: false, maximizable: false,
            minimizable: false, fullscreenable: false, center: true,
            backgroundColor: '#1e1e1e', title: windowTitle,
            webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
          });
          loaded = win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`).catch(() => {});
        }
        const w = win;
        // JSON is a valid JS literal — the text goes in as data, never as code.
        const arg = JSON.stringify(text);
        void loaded?.then(() => {
          if (!w.isDestroyed()) void w.webContents.executeJavaScript(`window.setProgress(${arg})`).catch(() => {});
        });
      } catch { /* the splash is cosmetic — never block the update */ }
    },
    close() {
      try { if (win && !win.isDestroyed()) win.destroy(); } catch { /* gone */ }
      win = null;
      loaded = null;
    },
  };
}
