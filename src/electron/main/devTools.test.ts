import { describe, expect, it, vi } from 'vitest';
import { isDevToolsKey, wireDevToolsKeys, type KeyInput } from './devTools';

const key = (k: string, mods: Partial<KeyInput> = {}): KeyInput =>
  ({ type: 'keyDown', key: k, control: false, shift: false, ...mods });

describe('isDevToolsKey', () => {
  it('is F12 or Ctrl+Shift+I, on key down only', () => {
    expect(isDevToolsKey(key('F12'))).toBe(true);
    expect(isDevToolsKey(key('I', { control: true, shift: true }))).toBe(true);
    expect(isDevToolsKey(key('i', { control: true, shift: true }))).toBe(true);
    expect(isDevToolsKey(key('F12', { type: 'keyUp' }))).toBe(false);
    expect(isDevToolsKey(key('i', { control: true }))).toBe(false);
    expect(isDevToolsKey(key('I', { shift: true }))).toBe(false);
    expect(isDevToolsKey(key('h'))).toBe(false);
  });
});

type Listener = (...args: unknown[]) => void;
function emitter() {
  const ls = new Map<string, Listener[]>();
  return {
    on(ev: string, fn: Listener) { ls.set(ev, [...(ls.get(ev) ?? []), fn]); return this; },
    emit(ev: string, ...args: unknown[]) { for (const fn of ls.get(ev) ?? []) fn(...args); },
  };
}

function fakeWindow() {
  let destroyed = false;
  const w = {
    ...emitter(),
    webContents: emitter(),
    isDestroyed: () => destroyed,
    showInactive: vi.fn(),
    destroy: vi.fn(() => { destroyed = true; w.emit('closed'); }),
    /** The window's own X. */
    closeByUser() { destroyed = true; w.emit('closed'); },
  };
  return w;
}

function setup() {
  const windows: ReturnType<typeof fakeWindow>[] = [];
  const host = {
    ...emitter(),
    setDevToolsWebContents: vi.fn(),
    openDevTools: vi.fn(),
    closeDevTools: vi.fn(),
  };
  const newWindow = vi.fn(() => { const w = fakeWindow(); windows.push(w); return w; });
  wireDevToolsKeys(host, newWindow);
  return { host, newWindow, windows };
}

function press(target: { emit(ev: string, ...a: unknown[]): void }, input: KeyInput) {
  const e = { preventDefault: vi.fn() };
  target.emit('before-input-event', e, input);
  return e;
}

describe('wireDevToolsKeys', () => {
  it('hosts the tools in a window of its own, shown without taking the keyboard', () => {
    const { host, windows } = setup();
    const e = press(host, key('F12'));
    expect(e.preventDefault).toHaveBeenCalled();
    expect(windows).toHaveLength(1);
    const [w] = windows;
    // The window must be given before opening, or Electron hosts the tools
    // itself (docked first, which moved the app's focus — VM 26, v3.5.53).
    expect(host.setDevToolsWebContents).toHaveBeenCalledWith(w!.webContents);
    expect(host.setDevToolsWebContents.mock.invocationCallOrder[0])
      .toBeLessThan(host.openDevTools.mock.invocationCallOrder[0]!);
    expect(host.openDevTools).toHaveBeenCalledWith({ mode: 'detach', activate: false });
    expect(w!.showInactive).toHaveBeenCalled();
  });

  it('closes them on the next press, from the app or from the tools window', () => {
    const { host, windows } = setup();
    press(host, key('F12'));
    press(host, key('F12'));
    expect(host.closeDevTools).toHaveBeenCalledTimes(1);
    expect(windows[0]!.destroy).toHaveBeenCalled();

    press(host, key('F12'));
    expect(windows).toHaveLength(2);
    const e = press(windows[1]!.webContents, key('I', { control: true, shift: true }));
    expect(e.preventDefault).toHaveBeenCalled();
    expect(host.closeDevTools).toHaveBeenCalledTimes(2);
    expect(windows[1]!.destroy).toHaveBeenCalled();
  });

  it('opens a fresh window after the tools window was closed with its X', () => {
    const { host, newWindow } = setup();
    press(host, key('F12'));
    (newWindow.mock.results[0]!.value as ReturnType<typeof fakeWindow>).closeByUser();
    press(host, key('F12'));
    expect(newWindow).toHaveBeenCalledTimes(2);
    expect(host.closeDevTools).not.toHaveBeenCalled();
    expect(host.openDevTools).toHaveBeenCalledTimes(2);
  });

  it('leaves every other key alone', () => {
    const { host, newWindow } = setup();
    const e = press(host, key('h'));
    expect(e.preventDefault).not.toHaveBeenCalled();
    expect(newWindow).not.toHaveBeenCalled();
    expect(host.openDevTools).not.toHaveBeenCalled();
  });
});
