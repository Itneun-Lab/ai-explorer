import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The real fs, with the calls counted: what is asked of the disk is the point here.
const calls = vi.hoisted(() => ({ open: [] as string[], readdir: [] as string[], stat: [] as string[] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    open: ((path: string, ...rest: unknown[]) => { calls.open.push(String(path)); return (real.open as (...a: unknown[]) => unknown)(path, ...rest); }) as typeof real.open,
    readdir: ((path: string, ...rest: unknown[]) => { calls.readdir.push(String(path)); return (real.readdir as (...a: unknown[]) => unknown)(path, ...rest); }) as typeof real.readdir,
    stat: ((path: string, ...rest: unknown[]) => { calls.stat.push(String(path)); return (real.stat as (...a: unknown[]) => unknown)(path, ...rest); }) as typeof real.stat,
  };
});

const { ConversationTitles } = await import('./conversationTitle.js');
const { claudeProjectSlug } = await import('./conversations.js');

const U = '11111111-2222-4333-8444-555555555555';
const V = '99999999-8888-4777-8666-555555555555';
const j = (o: unknown): string => `${JSON.stringify(o)}\n`;

let root: string;
let projects: string;
let index: string;
let titles: InstanceType<typeof ConversationTitles>;
const cwd = 'D:\\work\\proj';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ai-explorer-titles-shared-'));
  projects = join(root, 'projects');
  index = join(root, 'session_index.jsonl');
  titles = new ConversationTitles({ claudeProjectsDir: () => projects, codexIndexFile: () => index });
  calls.open.length = 0; calls.readdir.length = 0; calls.stat.length = 0;
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('lookups that arrive together share the work', () => {
  it('codex: many lookups of a small index at once read it once', async () => {
    writeFileSync(index, j({ id: U, thread_name: 'A' }) + j({ id: V, thread_name: 'B' }));
    const got = await Promise.all([
      titles.lookup('codex', U, cwd), titles.lookup('codex', U, cwd), titles.lookup('codex', V, cwd),
      titles.lookup('codex', U, cwd), titles.lookup('codex', V, cwd),
    ]);
    expect(got).toEqual(['A', 'A', 'B', 'A', 'B']);
    expect(calls.open.filter((p) => p === index)).toHaveLength(1);
    // Later ones, the file unchanged, read nothing more.
    expect(await titles.lookup('codex', U, cwd)).toBe('A');
    expect(calls.open.filter((p) => p === index)).toHaveLength(1);
  });

  it('codex: the same id asked at once of a big index is searched once', async () => {
    const big = new ConversationTitles({ claudeProjectsDir: () => projects, codexIndexFile: () => index }, { chunkBytes: 512, wholeIndexBytes: 1024 });
    writeFileSync(index, j({ id: U, thread_name: '대상' }) + j({ id: V, thread_name: 'x'.repeat(100) }).repeat(60));
    const got = await Promise.all([big.lookup('codex', U, cwd), big.lookup('codex', U, cwd), big.lookup('codex', U, cwd)]);
    expect(got).toEqual(['대상', '대상', '대상']);
    expect(calls.open.filter((p) => p === index)).toHaveLength(1);
  });

  it('claude: many lookups of one record at once read it once', async () => {
    const dir = join(projects, claudeProjectSlug(cwd));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${U}.jsonl`);
    writeFileSync(file, j({ type: 'ai-title', aiTitle: '제목' }));
    const got = await Promise.all([titles.lookup('claude', U, cwd), titles.lookup('claude', U, cwd), titles.lookup('claude', U, cwd)]);
    expect(got).toEqual(['제목', '제목', '제목']);
    expect(calls.open.filter((p) => p === file)).toHaveLength(1);
  });
});

describe('finding a claude record', () => {
  it('under another project folder: the folders are listed once; the next lookup goes straight to the path found', async () => {
    const other = join(projects, 'other');
    mkdirSync(other, { recursive: true });
    const file = join(other, `${U}.jsonl`);
    writeFileSync(file, j({ type: 'ai-title', aiTitle: '다른 폴더' }));
    expect(await titles.lookup('claude', U, cwd)).toBe('다른 폴더');
    expect(calls.readdir).toEqual([projects]);
    calls.stat.length = 0;
    expect(await titles.lookup('claude', U, cwd)).toBe('다른 폴더');
    expect(calls.readdir).toEqual([projects]);
    expect(calls.stat[0]).toBe(file);
  });

  it('the scan of the other folders skips the tab folder’s own (already looked at)', async () => {
    const own = join(projects, claudeProjectSlug(cwd));
    mkdirSync(own, { recursive: true });
    mkdirSync(join(projects, 'other'), { recursive: true });
    expect(await titles.lookup('claude', U, cwd)).toBeNull();
    const asked = calls.stat.filter((p) => p.endsWith(`${U}.jsonl`));
    expect(asked.filter((p) => p === join(own, `${U}.jsonl`))).toHaveLength(1);
    expect(asked).toContain(join(projects, 'other', `${U}.jsonl`));
  });
});
