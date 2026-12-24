import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { countServerTrees, readListeningPids, readParents, readServerTrees } from './serverProcs.js';

describe('countServerTrees', () => {
  // bash 1 → npm 2 → node 3 (front) and node 4 (back); bash 5 → vitest 6
  const parents = new Map([[1, 99], [2, 1], [3, 2], [4, 2], [5, 99], [6, 5]]);
  const all = [1, 2, 3, 4, 5, 6];
  it('two listeners under one shell are one server', () => {
    expect(countServerTrees(all, parents, new Set([3, 4]))).toBe(1);
  });
  it('one in each shell are two; listeners elsewhere on the PC do not count', () => {
    expect(countServerTrees(all, parents, new Set([3, 6, 777]))).toBe(2);
    expect(countServerTrees(all, parents, new Set([777]))).toBe(0);
  });
  it('a loop from a reused pid ends', () => {
    expect(countServerTrees([1, 2], new Map([[1, 2], [2, 1]]), new Set([1]))).toBe(1);
  });
});

describe.runIf(process.platform === 'win32' && process.arch === 'x64')('on this PC', () => {
  const kids: ChildProcess[] = [];
  afterEach(() => { for (const k of kids.splice(0)) k.kill(); });
  const start = async (code: string): Promise<number> => {
    const k = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    kids.push(k);
    await new Promise<void>((res, rej) => { k.stdout!.once('data', () => res()); k.once('exit', () => rej(new Error('exited'))); });
    return k.pid!;
  };
  const server = (host: string): string => `require('net').createServer().listen(0,'${host}',()=>console.log('up'))`;

  it('tells a server (IPv4, IPv6) from a program that only runs', async () => {
    const [v4, v6, plain] = await Promise.all([
      start(server('127.0.0.1')), start(server('::1')), start("console.log('up');setInterval(()=>{},1000)"),
    ]);
    const listening = readListeningPids()!;
    expect([listening.has(v4), listening.has(v6), listening.has(plain)]).toEqual([true, true, false]);
    expect(readParents([v4])!.get(v4)).toBe(process.pid);
    expect(readServerTrees([v4, plain])).toBe(1);
    expect(readServerTrees([plain])).toBe(0);
  });
});
