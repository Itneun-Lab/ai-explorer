import { describe, expect, it } from 'vitest';
import { APP_ORIGIN, isAppSender, isAppUrl, windowOpenAction } from './appOrigin';

describe('isAppUrl', () => {
  it('accepts only the app\'s own pages', () => {
    expect(isAppUrl(`${APP_ORIGIN}/`)).toBe(true);
    expect(isAppUrl(`${APP_ORIGIN}/index.html#x`)).toBe(true);
    expect(isAppUrl('file:///C:/Users/me/Downloads/evil.html')).toBe(false);
    expect(isAppUrl('https://example.com/')).toBe(false);
    expect(isAppUrl('app://ai-explorer.evil/')).toBe(false);
    expect(isAppUrl('app://other/')).toBe(false);
    expect(isAppUrl('not a url')).toBe(false);
  });
});

describe('isAppSender', () => {
  const win = { isDestroyed: () => false, webContents: { id: 7 } };
  const top = (url: string) => ({ url, parent: null });

  it('accepts the main window\'s top frame showing the app', () => {
    expect(isAppSender({ sender: { id: 7 }, senderFrame: top(`${APP_ORIGIN}/`) }, win)).toBe(true);
  });

  it('refuses the same window after it was navigated to another page', () => {
    expect(isAppSender({ sender: { id: 7 }, senderFrame: top('file:///C:/evil.html') }, win)).toBe(false);
  });

  it('refuses a sub-frame, another window, a gone frame or a closed window', () => {
    expect(isAppSender({ sender: { id: 7 }, senderFrame: { url: `${APP_ORIGIN}/`, parent: {} } }, win)).toBe(false);
    expect(isAppSender({ sender: { id: 8 }, senderFrame: top(`${APP_ORIGIN}/`) }, win)).toBe(false);
    expect(isAppSender({ sender: { id: 7 }, senderFrame: null }, win)).toBe(false);
    expect(isAppSender({ sender: { id: 7 }, senderFrame: top(`${APP_ORIGIN}/`) }, null)).toBe(false);
    expect(isAppSender({ sender: { id: 7 }, senderFrame: top(`${APP_ORIGIN}/`) }, { ...win, isDestroyed: () => true })).toBe(false);
  });
});

describe('windowOpenAction', () => {
  it('sends web links to the browser and never opens a window inside the app', () => {
    expect(windowOpenAction('https://status.claude.com/')).toEqual({ external: 'https://status.claude.com/' });
    expect(windowOpenAction('http://localhost:3000/')).toEqual({ external: 'http://localhost:3000/' });
    expect(windowOpenAction('file:///C:/evil.html')).toEqual({ external: null });
    expect(windowOpenAction(`${APP_ORIGIN}/`)).toEqual({ external: null });
  });
});
