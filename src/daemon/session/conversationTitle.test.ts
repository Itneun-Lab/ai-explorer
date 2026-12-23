import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_LIMITS, TITLE_MAX,
  ConversationTitles, claudeTitleFromText, claudeTitleParts, codexTitlesFromIndex, readLinesBackward,
} from './conversationTitle.js';
import { claudeProjectSlug, codexSessionIndexFile } from './conversations.js';

const U = '11111111-2222-4333-8444-555555555555';
const V = '99999999-8888-4777-8666-555555555555';
const j = (o: unknown): string => `${JSON.stringify(o)}\n`;

describe('claudeTitleFromText', () => {
  it('takes the last agent-name, and that beats any ai-title', () => {
    const text = j({ type: 'ai-title', aiTitle: '생성 제목', sessionId: U })
      + j({ type: 'agent-name', agentName: '첫 이름', sessionId: U })
      + j({ type: 'user', message: { content: 'hi' } })
      + j({ type: 'agent-name', agentName: '마지막 이름', sessionId: U })
      + j({ type: 'ai-title', aiTitle: '더 나중 생성 제목', sessionId: U });
    expect(claudeTitleFromText(text)).toBe('마지막 이름');
  });

  it('falls back to the last ai-title', () => {
    const text = j({ type: 'ai-title', aiTitle: 'A', sessionId: U }) + j({ type: 'ai-title', aiTitle: 'B', sessionId: U });
    expect(claudeTitleFromText(text)).toBe('B');
  });

  it('is null with no title line (custom-title is not read)', () => {
    expect(claudeTitleFromText('')).toBeNull();
    expect(claudeTitleFromText(j({ type: 'user', message: 'x' }) + j({ type: 'custom-title', customTitle: 'nope' }))).toBeNull();
  });

  it('judges by the line’s own type: a conversation quoting the words is not a title', () => {
    const quote = j({ type: 'assistant', message: { content: '{"type":"agent-name","agentName":"가짜"} and "ai-title"' } });
    const nested = j({ type: 'user', message: { type: 'agent-name', agentName: '안쪽' } });
    expect(claudeTitleFromText(quote + nested)).toBeNull();
  });

  it('skips lines that do not parse (cut short) and empty titles', () => {
    const text = '{"type":"agent-name","agentName":"잘림\n'
      + j({ type: 'agent-name', agentName: '정상' })
      + j({ type: 'agent-name', agentName: '   ' })
      + '{"type":"ai-title","aiTitle":"끝이 잘';
    expect(claudeTitleParts(text)).toEqual({ agent: '정상', ai: null });
  });

  it('folds whitespace and cuts a very long title', () => {
    expect(claudeTitleFromText(j({ type: 'ai-title', aiTitle: '  a\n b\t\tc  ' }))).toBe('a b c');
    const long = claudeTitleFromText(j({ type: 'ai-title', aiTitle: 'x'.repeat(TITLE_MAX + 50) }));
    expect(long).toBe(`${'x'.repeat(TITLE_MAX)}…`);
  });

  it('reads CRLF lines', () => {
    expect(claudeTitleFromText(`{"type":"ai-title","aiTitle":"씨알"}\r\n`)).toBe('씨알');
  });
});

describe('codexTitlesFromIndex', () => {
  it('keeps the last thread_name of each id, ids compared in lower case', () => {
    const text = j({ id: U, thread_name: '옛 이름', updated_at: '1' })
      + j({ id: V.toUpperCase(), thread_name: '다른 대화', updated_at: '2' })
      + j({ id: U, thread_name: '새 이름', updated_at: '3' })
      + 'not json\n'
      + j({ id: U, thread_name: '', updated_at: '4' })
      + j({ thread_name: 'no id' });
    const m = codexTitlesFromIndex(text);
    expect(m.get(U)).toBe('새 이름');
    expect(m.get(V)).toBe('다른 대화');
    expect(m.size).toBe(2);
  });
});

describe('ConversationTitles', () => {
  let root: string;
  let projects: string;
  let index: string;
  const cwd = 'D:\\work\\proj';
  let titles: ConversationTitles;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ai-explorer-titles-'));
    projects = join(root, 'projects');
    index = join(root, 'codex', 'session_index.jsonl');
    mkdirSync(join(root, 'codex'), { recursive: true });
    titles = new ConversationTitles({ claudeProjectsDir: () => projects, codexIndexFile: () => index });
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  const claudeFile = (folder: string = claudeProjectSlug(cwd), id: string = U): string => {
    mkdirSync(join(projects, folder), { recursive: true });
    return join(projects, folder, `${id}.jsonl`);
  };

  it('claude: reads the record in the tab folder’s project folder', async () => {
    writeFileSync(claudeFile(), j({ type: 'ai-title', aiTitle: '제목' }));
    expect(await titles.lookup('claude', U, cwd)).toBe('제목');
  });

  it('claude: finds the record under another project folder', async () => {
    writeFileSync(claudeFile('other'), j({ type: 'agent-name', agentName: '다른 폴더' }));
    expect(await titles.lookup('claude', U, cwd)).toBe('다른 폴더');
  });

  it('claude: null for no record, no projects folder, no title, a bad id', async () => {
    expect(await titles.lookup('claude', U, cwd)).toBeNull();
    mkdirSync(projects, { recursive: true });
    expect(await titles.lookup('claude', U, cwd)).toBeNull();
    writeFileSync(claudeFile(), j({ type: 'user', message: 'x' }));
    expect(await titles.lookup('claude', U, cwd)).toBeNull();
    expect(await titles.lookup('claude', '../../x', cwd)).toBeNull();
  });

  it('claude: an unchanged record (mtime and size) comes from the cache; a changed one is read again', async () => {
    const f = claudeFile();
    const when = new Date(2026, 0, 1);
    writeFileSync(f, j({ type: 'ai-title', aiTitle: 'one' }));
    utimesSync(f, when, when);
    expect(await titles.lookup('claude', U, cwd)).toBe('one');
    // Same size and mtime: the cache answers, the file is not read again.
    writeFileSync(f, j({ type: 'ai-title', aiTitle: 'two' }));
    utimesSync(f, when, when);
    expect(await titles.lookup('claude', U, cwd)).toBe('one');
    // Another size: read again.
    appendFileSync(f, j({ type: 'ai-title', aiTitle: 'three' }));
    expect(await titles.lookup('claude', U, cwd)).toBe('three');
  });

  /** `bytes` or more of lines that are not titles. */
  const filler = (bytes: number): string => {
    const line = j({ type: 'user', message: { content: '가나다 p'.repeat(150) } });
    return line.repeat(Math.ceil(bytes / Buffer.byteLength(line)));
  };

  it('claude: a name only in the middle of a file bigger than a chunk is found', async () => {
    const f = claudeFile();
    writeFileSync(f, filler(3 * DEFAULT_LIMITS.chunkBytes) + j({ type: 'agent-name', agentName: '가운데 이름' }) + filler(3 * DEFAULT_LIMITS.chunkBytes));
    expect(await titles.lookup('claude', U, cwd)).toBe('가운데 이름');
  });

  it('claude: the last agent-name wins over earlier ones and over every ai-title, wherever they are', async () => {
    const f = claudeFile();
    writeFileSync(f, j({ type: 'agent-name', agentName: '옛 이름' }) + filler(2 * DEFAULT_LIMITS.chunkBytes)
      + j({ type: 'agent-name', agentName: '새 이름' }) + filler(DEFAULT_LIMITS.chunkBytes)
      + j({ type: 'ai-title', aiTitle: '끝 생성' }));
    expect(await titles.lookup('claude', U, cwd)).toBe('새 이름');
  });

  it('claude: with no agent-name, the last ai-title (the first met from the end) counts', async () => {
    const f = claudeFile();
    writeFileSync(f, j({ type: 'ai-title', aiTitle: '앞 생성' }) + filler(2 * DEFAULT_LIMITS.chunkBytes)
      + j({ type: 'ai-title', aiTitle: '뒤 생성' }) + filler(DEFAULT_LIMITS.chunkBytes));
    expect(await titles.lookup('claude', U, cwd)).toBe('뒤 생성');
  });

  it('claude: an ai-title near the end does not hide an agent-name far before it', async () => {
    const f = claudeFile();
    writeFileSync(f, j({ type: 'agent-name', agentName: '먼 이름' }) + filler(3 * DEFAULT_LIMITS.chunkBytes) + j({ type: 'ai-title', aiTitle: '가까운 생성' }));
    expect(await titles.lookup('claude', U, cwd)).toBe('먼 이름');
  });

  it('claude: nothing is read further back than maxBytes', async () => {
    const small = new ConversationTitles({ claudeProjectsDir: () => projects, codexIndexFile: () => index }, { chunkBytes: 1000, maxBytes: 5000 });
    const f = claudeFile();
    writeFileSync(f, j({ type: 'agent-name', agentName: '너무 먼 이름' }) + filler(20_000) + j({ type: 'ai-title', aiTitle: '가까운 생성' }));
    expect(await small.lookup('claude', U, cwd)).toBe('가까운 생성');
    writeFileSync(f, j({ type: 'agent-name', agentName: '너무 먼 이름' }) + filler(20_000));
    expect(await small.lookup('claude', U, cwd)).toBeNull();
  });

  it('claude: a title line cut by a chunk edge (even inside a Korean character) is still read, at every offset', async () => {
    const line = j({ type: 'agent-name', agentName: '한글 이름입니다 가나다라마바사' });
    for (let pad = 0; pad < 40; pad++) {
      const f = claudeFile();
      const text = j({ type: 'user', message: 'x'.repeat(pad) }) + line + j({ type: 'user', message: '끝' });
      writeFileSync(f, text);
      for (const chunkBytes of [7, 16, 33]) {
        const t = new ConversationTitles({ claudeProjectsDir: () => projects, codexIndexFile: () => index }, { chunkBytes });
        expect(await t.lookup('claude', U, cwd), `pad ${pad} chunk ${chunkBytes}`).toBe('한글 이름입니다 가나다라마바사');
      }
      rmSync(f);
    }
  });

  it('claude: finds the record where it was found before, and again when it has moved', async () => {
    const other = claudeFile('other');
    writeFileSync(other, j({ type: 'ai-title', aiTitle: '옮겨질 대화' }));
    expect(await titles.lookup('claude', U, cwd)).toBe('옮겨질 대화');
    rmSync(other);
    writeFileSync(claudeFile(), j({ type: 'ai-title', aiTitle: '제자리 대화' }));
    expect(await titles.lookup('claude', U, cwd)).toBe('제자리 대화');
  });

  it('codex: the last thread_name of the id in session_index.jsonl', async () => {
    writeFileSync(index, j({ id: U, thread_name: '옛' }) + j({ id: V, thread_name: 'V' }) + j({ id: U, thread_name: '새' }));
    expect(await titles.lookup('codex', U, cwd)).toBe('새');
    expect(await titles.lookup('codex', V.toUpperCase(), cwd)).toBe('V');
    expect(await titles.lookup('codex', '22222222-2222-4222-8222-222222222222', cwd)).toBeNull();
  });

  it('codex: sees lines appended later; null without an index', async () => {
    expect(await titles.lookup('codex', U, cwd)).toBeNull();
    writeFileSync(index, j({ id: U, thread_name: 'A' }));
    expect(await titles.lookup('codex', U, cwd)).toBe('A');
    appendFileSync(index, j({ id: U, thread_name: 'B' }));
    expect(await titles.lookup('codex', U, cwd)).toBe('B');
  });

  it('codex: a big index is searched from its end for the one id; an id only near the start is found', async () => {
    const t = new ConversationTitles({ claudeProjectsDir: () => projects, codexIndexFile: () => index }, { chunkBytes: 4096, wholeIndexBytes: 8192 });
    const pad = j({ id: V, thread_name: '다른 대화 '.repeat(10) });
    const fill = pad.repeat(Math.ceil(40_000 / Buffer.byteLength(pad)));
    writeFileSync(index, j({ id: U, thread_name: '맨 앞 대화' }) + fill + j({ id: V, thread_name: '끝 대화' }));
    expect(await t.lookup('codex', U, cwd)).toBe('맨 앞 대화');
    expect(await t.lookup('codex', V, cwd)).toBe('끝 대화');
    expect(await t.lookup('codex', '22222222-2222-4222-8222-222222222222', cwd)).toBeNull();
    // The last line of an id counts in a big index too.
    appendFileSync(index, j({ id: U, thread_name: '고친 이름' }));
    expect(await t.lookup('codex', U, cwd)).toBe('고친 이름');
  });

  it('codex: a small index is read whole and kept as a map (several ids)', async () => {
    writeFileSync(index, j({ id: U, thread_name: 'A' }) + j({ id: V, thread_name: 'B' }));
    const [a, b] = await Promise.all([titles.lookup('codex', U, cwd), titles.lookup('codex', V, cwd)]);
    expect([a, b]).toEqual(['A', 'B']);
  });

  it('agy and other tools have no title source', async () => {
    writeFileSync(index, j({ id: U, thread_name: 'A' }));
    writeFileSync(claudeFile(), j({ type: 'ai-title', aiTitle: 'T' }));
    expect(await titles.lookup('agy', U, cwd)).toBeNull();
    expect(await titles.lookup('shell', U, cwd)).toBeNull();
  });

  it('codex index path follows CODEX_HOME', () => {
    expect(codexSessionIndexFile({}, 'H')).toBe(join('H', '.codex', 'session_index.jsonl'));
    expect(codexSessionIndexFile({ CODEX_HOME: 'D:\\cx' }, 'H')).toBe(join('D:\\cx', 'session_index.jsonl'));
  });
});

describe('readLinesBackward', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ai-explorer-lines-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const collect = async (path: string, chunkBytes: number, maxBytes = 1 << 30): Promise<string[]> => {
    const out: string[] = [];
    for await (const b of readLinesBackward(path, { chunkBytes, maxBytes })) out.push(b.toString('utf8'));
    return out;
  };

  it('gives every line last to first, whatever the chunk size cuts (lines, Korean characters, empty lines)', async () => {
    const texts = [
      '가나다\n라마바\n\n사\n',
      '가나다\n라마바\n\n사',
      '\n\n\n',
      'a',
      '한 줄만 아주 길게 '.repeat(50),
      Array.from({ length: 60 }, (_, i) => `줄 ${i} ${'ㅎ'.repeat(i % 7)}`).join('\n'),
    ];
    for (const text of texts) {
      const path = join(dir, 'f.txt');
      writeFileSync(path, text);
      const want = text.split('\n').reverse();
      for (const chunkBytes of [1, 2, 3, 5, 8, 64, 1000, 1 << 20]) {
        expect(await collect(path, chunkBytes), `${JSON.stringify(text.slice(0, 12))} chunk ${chunkBytes}`).toEqual(want);
      }
    }
    // Thousands of 1-byte reads: ~0.6s alone, over 20s on a busy PC or a CI runner.
  }, 90_000);

  it('an empty file is the one empty line; the byte limit drops the line it cuts', async () => {
    const path = join(dir, 'f.txt');
    writeFileSync(path, '');
    expect(await collect(path, 8)).toEqual(['']);
    writeFileSync(path, 'aaaa\nbbbb\ncccc\n');
    expect(await collect(path, 4, 10)).toEqual(['', 'cccc']); // bbbb starts before the limit: not given
    expect(await collect(path, 4, 11)).toEqual(['', 'cccc', 'bbbb']); // its newline is in: given
    expect(await collect(path, 4, 100)).toEqual(['', 'cccc', 'bbbb', 'aaaa']);
  });

  it('stops reading and closes the file when the caller leaves the loop', async () => {
    const path = join(dir, 'f.txt');
    writeFileSync(path, 'x\n'.repeat(1000));
    for await (const _ of readLinesBackward(path, { chunkBytes: 16, maxBytes: 1 << 20 })) break;
    rmSync(path); // would fail on Windows if the handle were still open
    expect(() => writeFileSync(path, '')).not.toThrow();
  });
});
