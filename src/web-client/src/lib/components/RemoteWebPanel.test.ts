import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import RemoteWebPanel from './RemoteWebPanel.svelte';
import { daemonRequest } from '../api/transport';
import type { RemoteStatus, RemoteTailscale } from '../api/types';

vi.mock('../api/transport', () => ({ daemonRequest: vi.fn() }));
const req = vi.mocked(daemonRequest);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mounted: Record<string, any> | null = null;

const SERVE = 'tailscale serve --bg http://127.0.0.1:58490';
const base: RemoteStatus = {
  enabled: true, port: 58490, listening: true, error: null, devices: [], code: null, serveCommand: SERVE,
};
const off: RemoteStatus = { ...base, enabled: false, listening: false };

const reply = (s: RemoteStatus, status = 200) => ({ status, body: JSON.stringify(s) });
const TS_URL = '/api/remote/tailscale';
const calls = (method: string) => req.mock.calls.filter((c) => c[0] === method && c[1] !== TS_URL);
const tsCalls = () => req.mock.calls.filter((c) => c[1] === TS_URL);

/** The lookup's answer for the test (null = the request fails). */
let ts: RemoteTailscale | null = null;
const tsOk: RemoteTailscale = {
  found: true, running: true, address: 'https://my-pc.tail1234.ts.net', certs: true, serveOk: true, serveOther: false,
};

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  flushSync();
}
async function open(initial: RemoteStatus): Promise<void> {
  req.mockResolvedValueOnce(reply(initial));
  mounted = mount(RemoteWebPanel, { target: document.body });
  await settle();
}
const text = (): string => document.body.textContent ?? '';
const btn = (label: string, root: ParentNode = document): HTMLButtonElement | undefined =>
  [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
const dialogBtn = (label: string): HTMLButtonElement | undefined => btn(label, document.querySelector('.overlay') ?? document);
const toggle = (): HTMLInputElement => document.querySelector('input[type="checkbox"]') as HTMLInputElement;
const portInput = (): HTMLInputElement => document.querySelector('input[type="text"]') as HTMLInputElement;
function typePort(v: string): void {
  portInput().value = v;
  portInput().dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

beforeEach(() => {
  document.body.innerHTML = '';
  req.mockReset();
  ts = null;
  // The Tailscale lookup is answered by URL; queued once-values below are for the status calls.
  req.mockImplementation(async (_method: string, url: string) =>
    url === TS_URL && ts ? { status: 200, body: JSON.stringify(ts) } : { status: 500, body: '' });
  Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
});
afterEach(() => {
  if (mounted) { unmount(mounted); mounted = null; }
  vi.useRealTimers();
});

describe('RemoteWebPanel', () => {
  it('reads the status when opened', async () => {
    await open(off);
    expect(req).toHaveBeenCalledWith('GET', '/api/remote', undefined);
  });

  it('turning on asks first and PUTs enabled on confirm', async () => {
    await open(off);
    toggle().click();
    await settle();
    expect(document.querySelector('.overlay')?.textContent).toContain(
      'Tailscale 안의 등록한 기기에서 이 PC의 탭을 보고 Claude·Codex 탭에 입력할 수 있습니다. 켤까요?');
    expect(calls('PUT')).toHaveLength(0);
    req.mockResolvedValueOnce(reply(base));
    dialogBtn('켜기')!.click();
    await settle();
    expect(calls('PUT')).toEqual([['PUT', '/api/remote', JSON.stringify({ enabled: true })]]);
    expect(document.querySelector('.overlay')).toBeNull();
    expect(text()).toContain('듣는 중 (127.0.0.1:58490)');
  });

  it('cancelling the turn-on dialog sends nothing', async () => {
    await open(off);
    toggle().click();
    await settle();
    dialogBtn('취소')!.click();
    await settle();
    expect(calls('PUT')).toHaveLength(0);
    expect(document.querySelector('.overlay')).toBeNull();
    expect(toggle().checked).toBe(false);
  });

  it('turning off PUTs at once', async () => {
    await open(base);
    req.mockResolvedValueOnce(reply(off));
    toggle().click();
    await settle();
    expect(document.querySelector('.overlay')).toBeNull();
    expect(calls('PUT')).toEqual([['PUT', '/api/remote', JSON.stringify({ enabled: false })]]);
    expect(text()).toContain('꺼짐');
  });

  it('status line: listening, off and error', async () => {
    await open(base);
    expect(text()).toContain('듣는 중 (127.0.0.1:58490)');
    unmount(mounted!); document.body.innerHTML = '';
    await open(off);
    expect(document.querySelector('.status')?.textContent).toContain('꺼짐');
    unmount(mounted!); document.body.innerHTML = '';
    await open({ ...off, enabled: true, error: '포트가 이미 쓰이고 있습니다' });
    const st = document.querySelector('.status.error');
    expect(st?.textContent).toContain('포트가 이미 쓰이고 있습니다');
  });

  it('port: validates the range and PUTs the port', async () => {
    await open(base);
    typePort('80');
    expect(btn('바꾸기')!.disabled).toBe(true);
    expect(text()).toContain('1024~65535');
    typePort('70000');
    expect(btn('바꾸기')!.disabled).toBe(true);
    typePort('12.5');
    expect(btn('바꾸기')!.disabled).toBe(true);
    typePort('58500');
    expect(btn('바꾸기')!.disabled).toBe(false);
    expect(text()).not.toContain('1024~65535');
    req.mockResolvedValueOnce(reply({ ...base, port: 58500 }));
    btn('바꾸기')!.click();
    await settle();
    expect(calls('PUT')).toEqual([['PUT', '/api/remote', JSON.stringify({ port: 58500 })]]);
    expect(text()).toContain('127.0.0.1:58500');
  });

  it('기기 추가 only while listening', async () => {
    await open(off);
    expect(btn('기기 추가')).toBeUndefined();
  });

  it('shows the code with a countdown and drops it at 0', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    await open(base);
    const withCode = reply({ ...base, code: { code: '123456', expiresAt: 1_000_000 + 299_000 } });
    req.mockResolvedValue(withCode); // the looks while it is shown: still unused
    req.mockResolvedValueOnce(withCode);
    btn('기기 추가')!.click();
    await settle();
    expect(calls('POST')).toEqual([['POST', '/api/remote/code', undefined]]);
    expect(document.querySelector('.code')?.textContent).toContain('123456');
    expect(text()).toContain('4:59');
    expect(text()).toContain('휴대폰에서 원격 웹 주소를 열고 이 코드를 넣으세요');
    await vi.advanceTimersByTimeAsync(1000);
    flushSync();
    expect(text()).toContain('4:58');
    await vi.advanceTimersByTimeAsync(298_000);
    flushSync();
    expect(document.querySelector('.code')).toBeNull();
    expect(text()).not.toContain('123456');
    const gets = calls('GET').length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls('GET').length).toBe(gets); // run out: no more looks
  });

  it('a look that started before a user action does not put back the old state', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    await open(base);
    req.mockResolvedValueOnce(reply({ ...base, code: { code: '111111', expiresAt: 1_000_000 + 299_000 } }));
    btn('기기 추가')!.click();
    await settle();
    let late!: (v: { status: number; body: string }) => void;
    req.mockReturnValueOnce(new Promise((r) => { late = r; }));
    await vi.advanceTimersByTimeAsync(3000); // a look starts, its answer is slow
    req.mockResolvedValueOnce(reply(off)); // meanwhile the user turns it off
    toggle().click();
    await settle();
    expect(text()).toContain('꺼짐');
    late(reply({ ...base, code: { code: '111111', expiresAt: 1_000_000 + 299_000 } }));
    await settle();
    expect(text()).toContain('꺼짐');
    expect(document.querySelector('.code')).toBeNull();
  });

  it('a slow look is not joined by more', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    await open(base);
    req.mockResolvedValueOnce(reply({ ...base, code: { code: '123456', expiresAt: 1_000_000 + 299_000 } }));
    btn('기기 추가')!.click();
    await settle();
    const before = calls('GET').length;
    req.mockReturnValueOnce(new Promise(() => {})); // never answers
    await vi.advanceTimersByTimeAsync(12_000);
    expect(calls('GET').length).toBe(before + 1);
  });

  it('while a code is shown it looks again: a used code goes and the new device shows', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    await open(base);
    req.mockResolvedValueOnce(reply({ ...base, code: { code: '123456', expiresAt: 1_000_000 + 299_000 } }));
    btn('기기 추가')!.click();
    await settle();
    typePort('58501');
    const before = calls('GET').length;
    const dev = { id: 'd1', name: '내 폰', createdAt: 1_000_000, lastSeenAt: 1_002_000, push: false };
    req.mockResolvedValueOnce(reply({ ...base, devices: [dev] }));
    await vi.advanceTimersByTimeAsync(3000);
    await settle();
    expect(calls('GET').length).toBe(before + 1);
    expect(document.querySelector('.code')).toBeNull();
    expect(document.querySelectorAll('.device')).toHaveLength(1);
    expect(portInput().value).toBe('58501'); // a port being typed stays
    await vi.advanceTimersByTimeAsync(9000);
    expect(calls('GET').length).toBe(before + 1); // no code, no more looks
  });

  it('a failed look changes nothing', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    await open(base);
    req.mockResolvedValueOnce(reply({ ...base, code: { code: '123456', expiresAt: 1_000_000 + 299_000 } }));
    btn('기기 추가')!.click();
    await settle();
    req.mockRejectedValueOnce(new Error('ipc down'));
    await vi.advanceTimersByTimeAsync(3000);
    await settle();
    expect(document.querySelector('.code')?.textContent).toContain('123456');
    expect(document.querySelector('.req-error')).toBeNull();
  });

  it('lists devices and deleting asks first', async () => {
    const dev = { id: 'd1', name: '내 폰', createdAt: Date.UTC(2026, 11, 1, 12), lastSeenAt: null, push: true };
    const dev2 = { id: 'd2', name: '태블릿', createdAt: Date.UTC(2026, 11, 2, 12), lastSeenAt: Date.UTC(2026, 11, 5, 12), push: false };
    await open({ ...base, devices: [dev, dev2] });
    const rows = [...document.querySelectorAll('.device')];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('내 폰');
    expect(rows[0]!.textContent).toContain('없음');
    expect(rows[0]!.textContent).toContain('켜짐');
    expect(rows[1]!.textContent).toContain('꺼짐');
    expect(rows[1]!.textContent).not.toContain('없음');

    btn('지우기', rows[0] as HTMLElement)!.click();
    await settle();
    expect(document.querySelector('.overlay')?.textContent).toContain('내 폰 기기의 연결을 끊고 목록에서 지울까요?');
    expect(calls('DELETE')).toHaveLength(0);
    req.mockResolvedValueOnce(reply({ ...base, devices: [dev2] }));
    dialogBtn('지우기')!.click();
    await settle();
    expect(calls('DELETE')).toEqual([['DELETE', '/api/remote/devices/d1', undefined]]);
    expect(document.querySelectorAll('.device')).toHaveLength(1);
  });

  it('cancelling the delete dialog sends nothing', async () => {
    await open({ ...base, devices: [{ id: 'd1', name: '내 폰', createdAt: 0, lastSeenAt: null, push: false }] });
    btn('지우기')!.click();
    await settle();
    dialogBtn('취소')!.click();
    await settle();
    expect(calls('DELETE')).toHaveLength(0);
  });

  it('copies the serve command', async () => {
    await open(base);
    expect(document.querySelector('.cmd')?.textContent).toContain(SERVE);
    btn('복사')!.click();
    await settle();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(SERVE);
  });

  describe('the connect guide', () => {
    const mark = (n: number): string => document.querySelector(`li[data-step="${n}"] .mark`)?.textContent ?? '';

    it('looks up Tailscale once on open and shows ✓ for each step', async () => {
      ts = tsOk;
      await open(base);
      expect(tsCalls()).toHaveLength(1);
      expect([mark(1), mark(2), mark(3)]).toEqual(['✓', '✓', '✓']);
      expect(text()).toContain('Tailscale 관리 화면 › DNS에서 HTTPS 인증서 켜기');
      expect(text()).toContain('https://my-pc.tail1234.ts.net');
      expect(text()).toContain('홈 화면에 먼저 추가하고, 그 아이콘으로 연 뒤 연결하세요');
      expect(document.querySelectorAll('svg.qr')).toHaveLength(1); // the address, no code yet
      btn('주소 복사')!.click();
      await settle();
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('https://my-pc.tail1234.ts.net');
    });

    it('✗ for missing certs and serve, and warns when serve points elsewhere', async () => {
      ts = { ...tsOk, certs: false, serveOk: false, serveOther: true };
      await open(base);
      expect([mark(1), mark(2)]).toEqual(['✗', '✗']);
      expect(document.querySelector('.serve-other')?.textContent).toContain('다른 포트');
    });

    it('Tailscale not found: one line, ? marks, no address or QR', async () => {
      ts = { found: false, running: false, address: null, certs: false, serveOk: false, serveOther: false };
      await open(base);
      expect(text()).toContain('Tailscale을 찾지 못했습니다. 설치하고 로그인한 뒤 다시 확인을 누르세요');
      expect([mark(1), mark(2), mark(3)]).toEqual(['?', '?', '?']);
      expect(document.querySelector('svg.qr')).toBeNull();
    });

    it('Tailscale not running', async () => {
      ts = { found: true, running: false, address: null, certs: false, serveOk: false, serveOther: false };
      await open(base);
      expect(text()).toContain('Tailscale이 꺼져 있거나 로그인되지 않았습니다');
      expect(mark(3)).toBe('?');
    });

    it('a failed lookup leaves ? marks and no throw', async () => {
      await open(base); // ts = null: the request answers 500
      expect([mark(1), mark(2), mark(3)]).toEqual(['?', '?', '?']);
    });

    it('다시 확인 looks up again', async () => {
      ts = { found: true, running: true, address: null, certs: false, serveOk: false, serveOther: false };
      await open(base);
      expect(mark(1)).toBe('✗');
      ts = tsOk;
      btn('다시 확인')!.click();
      await settle();
      expect(tsCalls()).toHaveLength(2);
      expect(mark(1)).toBe('✓');
    });

    it('a successful port change looks Tailscale up again; a failed one does not', async () => {
      ts = tsOk;
      await open(base);
      expect(tsCalls()).toHaveLength(1);
      typePort('58500');
      req.mockResolvedValueOnce({ status: 409, body: '{"error":"x"}' });
      btn('바꾸기')!.click();
      await settle();
      expect(tsCalls()).toHaveLength(1);
      req.mockResolvedValueOnce(reply({ ...base, port: 58500 }));
      btn('바꾸기')!.click();
      await settle();
      expect(tsCalls()).toHaveLength(2);
    });

    it('a stale lookup answer arriving after a newer one is dropped', async () => {
      const pending: Array<(v: { status: number; body: string }) => void> = [];
      req.mockReset();
      req.mockImplementation(async (_m: string, url: string) =>
        url === TS_URL
          ? new Promise((r) => { pending.push(r); })
          : { status: 500, body: '' });
      req.mockResolvedValueOnce(reply(base));
      mounted = mount(RemoteWebPanel, { target: document.body });
      await settle();
      expect(pending).toHaveLength(1); // the lookup on open, still waiting
      typePort('58500');
      req.mockResolvedValueOnce(reply({ ...base, port: 58500 }));
      btn('바꾸기')!.click();
      await settle();
      expect(pending).toHaveLength(2); // the newer one
      pending[1]!({ status: 200, body: JSON.stringify(tsOk) });
      await settle();
      expect(mark(1)).toBe('✓');
      pending[0]!({ status: 200, body: JSON.stringify({ ...tsOk, certs: false, address: null }) });
      await settle();
      expect(mark(1)).toBe('✓'); // the old answer did not overwrite
      expect(text()).toContain('https://my-pc.tail1234.ts.net');
    });

    it('no QR while it is not listening', async () => {
      ts = tsOk;
      await open(off);
      expect(document.querySelector('svg.qr')).toBeNull();
      expect(text()).toContain('https://my-pc.tail1234.ts.net');
    });

    it('the pairing QR appears with address and code, goes with the code, and the poll does not look up', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      ts = tsOk;
      await open(base);
      req.mockResolvedValueOnce(reply({ ...base, code: { code: '123456', expiresAt: 1_000_000 + 299_000 } }));
      btn('기기 추가')!.click();
      await settle();
      expect(document.querySelector('.pair svg.qr')).not.toBeNull();
      expect(text()).toContain('휴대폰 카메라로 찍으면 코드가 채워집니다');
      await vi.advanceTimersByTimeAsync(3000);
      await vi.advanceTimersByTimeAsync(3000);
      await settle();
      expect(tsCalls()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(300_000);
      flushSync();
      expect(document.querySelector('.pair')).toBeNull();
      expect(document.querySelectorAll('svg.qr')).toHaveLength(1);
    });

    it('no pairing QR when the address is unknown', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      await open(base);
      req.mockResolvedValueOnce(reply({ ...base, code: { code: '123456', expiresAt: 1_000_000 + 299_000 } }));
      btn('기기 추가')!.click();
      await settle();
      expect(document.querySelector('.code')?.textContent).toContain('123456');
      expect(document.querySelector('svg.qr')).toBeNull();
      expect(text()).not.toContain('휴대폰 카메라로 찍으면');
    });
  });

  it('disables the controls while a request is in flight', async () => {
    await open(base);
    let done!: (v: { status: number; body: string }) => void;
    req.mockReturnValueOnce(new Promise((r) => { done = r; }));
    toggle().click();
    await settle();
    expect(toggle().disabled).toBe(true);
    expect(btn('기기 추가')!.disabled).toBe(true);
    done(reply(off));
    await settle();
    expect(toggle().disabled).toBe(false);
  });

  it('a failed request shows an error line and does not throw', async () => {
    await open(base);
    req.mockResolvedValueOnce({ status: 409, body: '{"error":"off"}' });
    btn('기기 추가')!.click();
    await settle();
    expect(document.querySelector('.req-error')?.textContent).toContain('요청이 실패했습니다');
    req.mockRejectedValueOnce(new Error('ipc down'));
    toggle().click();
    await settle();
    expect(document.querySelector('.req-error')?.textContent).toContain('요청이 실패했습니다');
  });

  it('a failed first read shows the error line', async () => {
    req.mockRejectedValueOnce(new Error('ipc down'));
    mounted = mount(RemoteWebPanel, { target: document.body });
    await settle();
    expect(document.querySelector('.req-error')?.textContent).toContain('요청이 실패했습니다');
  });
});
