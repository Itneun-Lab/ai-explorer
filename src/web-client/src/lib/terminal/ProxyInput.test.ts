import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommitDeduper, ProxyInput } from './ProxyInput';

describe('CommitDeduper', () => {
  it('drops the same text right after a commit with no keydown between', () => {
    const d = new CommitDeduper(100);
    d.committed('능', 1000);
    expect(d.isEcho('능', 1004)).toBe(true);
  });

  it('only drops one echo per commit', () => {
    const d = new CommitDeduper(100);
    d.committed('능', 1000);
    expect(d.isEcho('능', 1004)).toBe(true);
    expect(d.isEcho('능', 1008)).toBe(false);
  });

  it('keeps real typing: a keydown in between, other text, or outside the window', () => {
    const d = new CommitDeduper(100);
    d.committed('하', 1000);
    d.keydown();
    expect(d.isEcho('하', 1050)).toBe(false); // "하하" typed for real
    d.committed('하', 2000);
    expect(d.isEcho('다', 2005)).toBe(false);
    d.committed('하', 3000);
    expect(d.isEcho('하', 3200)).toBe(false);
  });
});

describe('ProxyInput — paste', () => {
  function paste(text: string): string[] {
    const sent: string[] = [];
    const host = document.createElement('div');
    document.body.appendChild(host);
    new ProxyInput((d) => sent.push(d)).attach(host);
    const ev = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clipboardData', { value: { getData: () => text } });
    host.querySelector('textarea')!.dispatchEvent(ev);
    return sent;
  }

  it('wraps the text in a bracketed paste', () => {
    expect(paste('a\nb')).toEqual(['\x1b[200~a\nb\x1b[201~']);
  });

  it('the text cannot end the bracketed paste: its escape bytes are taken out', () => {
    expect(paste('a\x1b[201~\rb\x9b201~c')).toEqual(['\x1b[200~a[201~\rb201~c\x1b[201~']);
    expect(paste('\x1b')).toEqual([]);
  });
});

describe('ProxyInput — click during 한글 composition', () => {
  function setup() {
    const sent: string[] = [];
    const host = document.createElement('div');
    document.body.appendChild(host);
    const p = new ProxyInput((d) => sent.push(d));
    p.attach(host);
    const ta = host.querySelector('textarea')!;
    return { sent, ta };
  }

  it('sends the committed syllable once when the IME re-inserts it as plain input', () => {
    const { sent, ta } = setup();
    ta.dispatchEvent(new CompositionEvent('compositionstart'));
    ta.dispatchEvent(new CompositionEvent('compositionend', { data: '능' }));
    // IME echo: same text as an ordinary insertText, no keydown first.
    ta.value = '능';
    ta.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: '능' }));
    expect(sent).toEqual(['능']);
    expect(ta.value).toBe('');
  });

  it('still sends a repeated syllable that was really typed', () => {
    const { sent, ta } = setup();
    ta.dispatchEvent(new CompositionEvent('compositionstart'));
    ta.dispatchEvent(new CompositionEvent('compositionend', { data: '하' }));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process' }));
    ta.dispatchEvent(new CompositionEvent('compositionstart'));
    ta.dispatchEvent(new CompositionEvent('compositionend', { data: '하' }));
    expect(sent).toEqual(['하', '하']);
  });
});

describe('ProxyInput — 한자 key (ㅁ + 한자 → special characters)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function setup() {
    const sent: string[] = [];
    const host = document.createElement('div');
    document.body.appendChild(host);
    new ProxyInput((d) => sent.push(d)).attach(host);
    const ta = host.querySelector('textarea')!;
    const key = (code: string, isComposing: boolean, k = 'Process', ctrlKey = false): void => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: k, code, isComposing, ctrlKey, cancelable: true }));
    };
    const start = (): void => { ta.dispatchEvent(new CompositionEvent('compositionstart')); };
    const end = (text: string): void => {
      ta.value = text;
      ta.dispatchEvent(new CompositionEvent('compositionend', { data: text }));
    };
    /** The Windows IME takes the committed letter back before its list opens. */
    const takeBack = (): void => {
      ta.value = '';
      ta.dispatchEvent(new InputEvent('input', { inputType: 'deleteContentBackward' }));
    };
    const compose = (text: string): void => { key('KeyA', false); start(); ta.value = text; };
    return { sent, ta, key, start, end, takeBack, compose };
  }

  // Event order recorded from the real Windows 11 Korean IME.
  it.each([['ControlRight', false], ['AltRight', false], ['Lang2', false], ['Space', true]])(
    'leaves the letter in the input for the IME and sends only the pick (%s)', (code, ctrl) => {
      const { sent, ta, key, start, end, takeBack, compose } = setup();
      compose('ㅁ');
      key(code, true, 'Process', ctrl);
      end('ㅁ');
      expect(ta.value).toBe('ㅁ'); // emptied here, the candidate list never opens
      expect(sent).toEqual([]);
      takeBack();
      start();
      vi.advanceTimersByTime(5000); // choosing takes a while
      key('Digit1', true);
      end('＃');
      expect(sent).toEqual(['＃']);
      expect(ta.value).toBe('');
      vi.advanceTimersByTime(5000);
      expect(sent).toEqual(['＃']);
    });

  it('a pick made with the mouse (no key) is sent at once', () => {
    const { sent, ta, key, start, end, takeBack, compose } = setup();
    compose('ㅁ');
    key('ControlRight', true);
    end('ㅁ');
    takeBack();
    start();
    end('☆');
    expect(sent).toEqual(['☆']);
    expect(ta.value).toBe('');
  });

  it('sends the letter when the IME opens no list', () => {
    const { sent, ta, key, end, compose } = setup();
    compose('ㅁ');
    key('ControlRight', true);
    end('ㅁ');
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual(['ㅁ']);
    expect(ta.value).toBe('');
  });

  it('sends the letter before a key typed right after it', () => {
    const { sent, key, end, compose } = setup();
    compose('ㅁ');
    key('ControlRight', true);
    end('ㅁ');
    key('Enter', false, 'Enter');
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual(['ㅁ', '\r']);
  });

  it('sends the letter when the focus leaves', () => {
    const { sent, ta, key, end, compose } = setup();
    compose('ㅁ');
    key('ControlRight', true);
    end('ㅁ');
    ta.dispatchEvent(new FocusEvent('blur'));
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual(['ㅁ']);
  });

  it('a letter ended by any other key is sent at once', () => {
    const { sent, ta, key, end, compose } = setup();
    compose('ㅁ');
    key('ControlRight', true);
    key('KeyS', true);
    end('ㅁ');
    expect(sent).toEqual(['ㅁ']);
    expect(ta.value).toBe('');
  });
});

describe('ProxyInput — Ctrl+C goes to the copy/interrupt handler', () => {
  function setup() {
    const sent: string[] = [];
    const ctrlC: KeyboardEvent[] = [];
    const host = document.createElement('div');
    document.body.appendChild(host);
    const p = new ProxyInput((d) => sent.push(d), (e) => { ctrlC.push(e); });
    p.attach(host);
    const ta = host.querySelector('textarea')!;
    const press = (key: string, code: string): void => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key, code, ctrlKey: true, bubbles: true, cancelable: true }));
    };
    return { sent, ctrlC, press };
  }

  it('on Ctrl+C', () => {
    const { sent, ctrlC, press } = setup();
    press('c', 'KeyC');
    expect(ctrlC).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it('on Ctrl+C typed with the Korean IME on (key is the jamo)', () => {
    const { ctrlC, press } = setup();
    press('ㅊ', 'KeyC');
    expect(ctrlC).toHaveLength(1);
  });

  it('not on another letter that sits on the physical C key (Dvorak: Ctrl+J)', () => {
    const { sent, ctrlC, press } = setup();
    press('j', 'KeyC');
    expect(ctrlC).toHaveLength(0);
    expect(sent.length).toBeGreaterThan(0); // went to the PTY as Ctrl+J
  });

  it('Ctrl+W is sent to the CLI as ^W', () => {
    const { sent, press } = setup();
    press('w', 'KeyW');
    expect(sent).toEqual(['\x17']);
  });
});
