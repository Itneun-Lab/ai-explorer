/**
 * F12 / Ctrl+Shift+I: the developer tools, in a window of their own that
 * does not take the keyboard.
 *
 * They used to open docked (Electron's default) and take the keyboard. What
 * the user went on typing for the terminal reached the Elements panel, where
 * `<body>` is selected: `h` hides it (visibility: hidden, still there after
 * the tools close) and Delete removes it. The whole app went black and
 * ignored clicks until a restart. Docking also narrowed the window, so every
 * terminal was resized and its CLI redrew.
 *
 * Electron's own detached tools (v3.5.53) still moved the app's keyboard
 * focus: on load they are first shown docked, which focuses them whatever
 * `activate` says, and then moved to a window of their own; the page got the
 * focus back by tab traversal, on the first title-bar button, so the next
 * keys pressed that button instead of reaching the terminal
 * (`InspectableWebContents::LoadCompleted` calls `ShowDevTools` before
 * `SetIsDocked`, Electron 35). Their keys never reached a listener either, so
 * F12 in that window did nothing. Tools hosted in a window the app makes
 * (`setDevToolsWebContents`) skip Electron's docking view altogether, and
 * that window's keys can be listened to.
 *
 * Kept free of Electron imports so it can be tested in plain Node.
 */

export interface KeyInput { type: string; key: string; control: boolean; shift: boolean }

interface InputEvent { preventDefault(): void }
type InputListener = (e: InputEvent, input: KeyInput) => void;

interface ContentsLike {
  on(event: 'before-input-event', listener: InputListener): unknown;
}

/** The window the tools are shown in: a fresh one each time, since contents
 *  given to `setDevToolsWebContents` must not have loaded anything. */
export interface ToolsWindow {
  readonly webContents: ContentsLike;
  on(event: 'closed', listener: () => void): unknown;
  isDestroyed(): boolean;
  showInactive(): void;
  destroy(): void;
}

export interface DevToolsHost extends ContentsLike {
  setDevToolsWebContents(tools: ContentsLike): void;
  openDevTools(options: { mode: 'detach'; activate: boolean }): void;
  closeDevTools(): void;
}

export function isDevToolsKey(input: KeyInput): boolean {
  if (input.type !== 'keyDown') return false;
  if (input.key === 'F12') return true;
  return input.control && input.shift && (input.key === 'I' || input.key === 'i');
}

/** The key opens the tools from the app and closes them from either window.
 *  Whether they are open is tracked here: Electron's `isDevToolsOpened()`
 *  only knows about tools it hosts itself. */
export function wireDevToolsKeys(app: DevToolsHost, newToolsWindow: () => ToolsWindow): void {
  let tools: ToolsWindow | null = null;

  const toggle = (): void => {
    if (tools && !tools.isDestroyed()) {
      const t = tools;
      tools = null;
      app.closeDevTools();
      t.destroy();
      return;
    }
    const t = newToolsWindow();
    tools = t;
    // Closed with its own X: the next key opens a new window.
    t.on('closed', () => { if (tools === t) tools = null; });
    t.webContents.on('before-input-event', onKey);
    app.setDevToolsWebContents(t.webContents);
    app.openDevTools({ mode: 'detach', activate: false });
    t.showInactive();
  };

  const onKey: InputListener = (e, input) => {
    if (!isDevToolsKey(input)) return;
    e.preventDefault();
    toggle();
  };
  app.on('before-input-event', onKey);
}
