import { createRequire } from 'node:module';

/**
 * Which of a tab's processes are servers: something in their process tree
 * listens on a TCP port. A dev server never ends by itself, so a claude tab
 * whose only background shells are servers counts as finished, while one with
 * a build or a test still running does not (processWatch.ts shellsLeft).
 * Read-only; null where unsupported (non-Windows, FFI load failure).
 */

type Fn = (...args: unknown[]) => unknown;
interface Api {
  OpenProcess: Fn;
  CloseHandle: Fn;
  NtQueryInformationProcess: Fn;
  GetExtendedTcpTable: Fn;
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
/** PROCESS_BASIC_INFORMATION on x64: 48 bytes, the parent's pid at +40. */
const PBI_SIZE = 48;
const PBI_PARENT = 40;
const TCP_TABLE_OWNER_PID_LISTENER = 3;
const ERROR_INSUFFICIENT_BUFFER = 122;
/** Address family, row size and where the pid is in a row (MIB_TCPROW_OWNER_PID,
 *  MIB_TCP6ROW_OWNER_PID). The rows follow a DWORD count. */
const TABLES = [
  { family: 2, row: 24, pid: 20 },
  { family: 23, row: 56, pid: 52 },
] as const;

let api: Api | null | undefined;

function load(): Api | null {
  if (api !== undefined) return api;
  api = null;
  if (process.platform !== 'win32' || process.arch !== 'x64') return null;
  try {
    const koffi = createRequire(import.meta.url)('koffi') as {
      load(name: string): { func(sig: string): Fn };
    };
    const k32 = koffi.load('kernel32.dll');
    api = {
      OpenProcess: k32.func('void* __stdcall OpenProcess(uint32, int, uint32)'),
      CloseHandle: k32.func('int __stdcall CloseHandle(void*)'),
      NtQueryInformationProcess: koffi.load('ntdll.dll')
        .func('int __stdcall NtQueryInformationProcess(void*, int, void*, uint32, void*)'),
      GetExtendedTcpTable: koffi.load('iphlpapi.dll')
        .func('uint32 __stdcall GetExtendedTcpTable(void*, _Inout_ uint32*, int, uint32, int, uint32)'),
    };
  } catch (err) {
    console.error('[ai-explorer] server processes unavailable:', (err as Error).message);
    api = null;
  }
  return api;
}

/** Every process on this PC that listens on a TCP port (IPv4 or IPv6). */
export function readListeningPids(): Set<number> | null {
  const a = load();
  if (!a) return null;
  const pids = new Set<number>();
  for (const t of TABLES) {
    const size = [16 * 1024];
    let read = false;
    // The table may grow between two calls: a few tries.
    for (let i = 0; i < 4 && !read; i++) {
      const buf = Buffer.alloc(size[0]!);
      const err = a.GetExtendedTcpTable(buf, size, 0, t.family, TCP_TABLE_OWNER_PID_LISTENER, 0);
      if (err === ERROR_INSUFFICIENT_BUFFER) { size[0] = size[0]! + 4096; continue; }
      if (err !== 0) break;
      const rows = Math.min(buf.readUInt32LE(0), Math.floor((buf.length - 4) / t.row));
      for (let r = 0; r < rows; r++) pids.add(buf.readUInt32LE(4 + r * t.row + t.pid));
      read = true;
    }
    if (!read) return null;
  }
  return pids;
}

/** pid → the pid that started it (which may have ended since). */
export function readParents(pids: readonly number[]): Map<number, number> | null {
  const a = load();
  if (!a) return null;
  const out = new Map<number, number>();
  for (const pid of pids) {
    const proc = a.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (!proc) continue;
    try {
      const buf = Buffer.alloc(PBI_SIZE);
      if (a.NtQueryInformationProcess(proc, 0, buf, buf.length, null) === 0) {
        out.set(pid, Number(buf.readBigUInt64LE(PBI_PARENT)));
      }
    } finally {
      a.CloseHandle(proc);
    }
  }
  return out;
}

/** How many separate process trees among `pids` hold a listening process:
 *  a front and a back end under one `npm run dev` are one. */
export function countServerTrees(
  pids: readonly number[], parents: ReadonlyMap<number, number>, listening: ReadonlySet<number>,
): number {
  const known = new Set(pids);
  const roots = new Set<number>();
  for (const pid of known) {
    if (!listening.has(pid)) continue;
    let root = pid;
    const walked = new Set([pid]); // a reused pid could close a loop
    for (;;) {
      const up = parents.get(root);
      if (up === undefined || !known.has(up) || walked.has(up)) break;
      walked.add(up);
      root = up;
    }
    roots.add(root);
  }
  return roots.size;
}

/** Of a tab's processes, how many trees are servers; null = can't tell. */
export function readServerTrees(pids: readonly number[]): number | null {
  const listening = readListeningPids();
  if (listening === null) return null;
  if (!pids.some((p) => listening.has(p))) return 0;
  const parents = readParents(pids);
  return parents === null ? null : countServerTrees(pids, parents, listening);
}
