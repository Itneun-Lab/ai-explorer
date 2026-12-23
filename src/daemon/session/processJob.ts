import type { ProcessUsage } from '../../shared/api.js';
import { closeSync, openSync, readSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename } from 'node:path';
export type { ProcessUsage } from '../../shared/api.js';

/**
 * Per-tab Windows Job Object — so closing a tab also ends the background
 * processes the tab's CLI started.
 *
 * node-pty's kill only ends the processes attached to the tab's console.
 * Anything a CLI launched without that console (claude's background shells,
 * a dev server started with windowsHide, a detached `npm run dev`) survived
 * the tab, holding memory, ports and file locks. Every descendant of the PTY
 * shell inherits the job, so on close the job's member list is exactly "what
 * this tab started" — even when the intermediate parents already exited.
 *
 * Only console-subsystem members are terminated. A GUI app launched from a
 * tab (the browser claude opens for login, VS Code via `code .`) is something
 * the user meant to keep, so it is left running. No KILL_ON_JOB_CLOSE either,
 * for the same reason. BREAKAWAY_OK lets programs that explicitly ask to
 * leave the job do so instead of failing CreateProcess.
 */

export interface ProcessJob {
  /** Adds a running process (and so its future children) to the job. */
  assign(pid: number): boolean;
  /** Ids of the job's live member processes (empty when unreadable). */
  memberPids(): number[];
  /** Terminates the job's console-program members. Returns how many. */
  killConsoleMembers(): number;
  /** Releases the job handle. Members keep running; after close the job has
   *  no members to list or kill. Idempotent. */
  close(): void;
}

type Fn = (...args: unknown[]) => unknown;
interface Win32 {
  CreateJobObjectW: Fn;
  SetInformationJobObject: Fn;
  QueryInformationJobObject: Fn;
  AssignProcessToJobObject: Fn;
  OpenProcess: Fn;
  TerminateProcess: Fn;
  QueryFullProcessImageNameW: Fn;
  K32GetProcessMemoryInfo: Fn;
  GetExitCodeProcess: Fn;
  CloseHandle: Fn;
}

const JobObjectBasicProcessIdList = 3;
const JobObjectExtendedLimitInformation = 9;
const JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x0800;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
/** sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION) on x64; LimitFlags at +16. */
const EXTENDED_LIMIT_SIZE = 144;
const LIMIT_FLAGS_OFFSET = 16;
/** Process-id list buffer: 2×DWORD header + ULONG_PTR per id. */
const MAX_LISTED = 1024;
const IMAGE_SUBSYSTEM_WINDOWS_GUI = 2;
const IMAGE_SUBSYSTEM_WINDOWS_CUI = 3;
/** PROCESS_MEMORY_COUNTERS_EX2 / _EX sizes on x64 and their field offsets. */
const PMC_EX2_SIZE = 96;
const PMC_EX_SIZE = 80;
const PMC_WORKING_SET = 16;
const PMC_PRIVATE_USAGE = 72;
const PMC_PRIVATE_WORKING_SET = 80;
const UNTOUCHED = 0xffff_ffff_ffff_ffffn;
const STILL_ACTIVE = 259;

let win32: Win32 | null | undefined;

function loadWin32(): Win32 | null {
  if (win32 !== undefined) return win32;
  win32 = null;
  if (process.platform !== 'win32' || process.arch !== 'x64') return null;
  try {
    // createRequire: koffi is CommonJS with a native addon, kept external to
    // the bundle; a plain `import` would also make it load off-Windows.
    const koffi = createRequire(import.meta.url)('koffi') as {
      load(name: string): { func(sig: string): Fn };
    };
    const k32 = koffi.load('kernel32.dll');
    win32 = {
      CreateJobObjectW: k32.func('void* __stdcall CreateJobObjectW(void*, void*)'),
      SetInformationJobObject: k32.func('int __stdcall SetInformationJobObject(void*, int, void*, uint32)'),
      QueryInformationJobObject: k32.func('int __stdcall QueryInformationJobObject(void*, int, void*, uint32, void*)'),
      AssignProcessToJobObject: k32.func('int __stdcall AssignProcessToJobObject(void*, void*)'),
      OpenProcess: k32.func('void* __stdcall OpenProcess(uint32, int, uint32)'),
      TerminateProcess: k32.func('int __stdcall TerminateProcess(void*, uint32)'),
      QueryFullProcessImageNameW: k32.func('int __stdcall QueryFullProcessImageNameW(void*, uint32, void*, _Inout_ uint32*)'),
      K32GetProcessMemoryInfo: k32.func('int __stdcall K32GetProcessMemoryInfo(void*, void*, uint32)'),
      GetExitCodeProcess: k32.func('int __stdcall GetExitCodeProcess(void*, _Out_ uint32*)'),
      CloseHandle: k32.func('int __stdcall CloseHandle(void*)'),
    };
  } catch (err) {
    console.error('[ai-explorer] process jobs unavailable:', (err as Error).message);
    win32 = null;
  }
  return win32;
}

/** Image subsystem from the exe's PE header; cached per path. */
const subsystemCache = new Map<string, number | null>();
function imageSubsystem(path: string): number | null {
  const key = path.toLowerCase();
  if (subsystemCache.has(key)) return subsystemCache.get(key)!;
  let result: number | null = null;
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const head = Buffer.alloc(1024);
    const n = readSync(fd, head, 0, head.length, 0);
    if (n >= 0x40 && head.readUInt16LE(0) === 0x5a4d) { // 'MZ'
      const pe = head.readUInt32LE(0x3c);
      // PE sig (4) + COFF header (20) → optional header; Subsystem at +68.
      const off = pe + 24 + 68;
      if (off + 2 <= n && head.readUInt32LE(pe) === 0x4550) result = head.readUInt16LE(off);
    }
  } catch { /* unreadable — treat as unknown */ } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* */ }
  }
  subsystemCache.set(key, result);
  return result;
}

function imagePath(api: Win32, proc: unknown): string | null {
  const buf = Buffer.alloc(1024 * 2);
  const size = [1024];
  if (!api.QueryFullProcessImageNameW(proc, 0, buf, size)) return null;
  return buf.toString('utf16le', 0, (size[0] ?? 0) * 2);
}

/** Creates a job, or null where unsupported (non-Windows, FFI load failure). */
export function createProcessJob(): ProcessJob | null {
  const api = loadWin32();
  if (!api) return null;
  let job: unknown = api.CreateJobObjectW(null, null);
  if (!job) return null;
  const info = Buffer.alloc(EXTENDED_LIMIT_SIZE);
  info.writeUInt32LE(JOB_OBJECT_LIMIT_BREAKAWAY_OK, LIMIT_FLAGS_OFFSET);
  api.SetInformationJobObject(job, JobObjectExtendedLimitInformation, info, info.length);

  const memberPids = (): number[] => {
    const buf = Buffer.alloc(8 + MAX_LISTED * 8);
    if (!job || !api.QueryInformationJobObject(job, JobObjectBasicProcessIdList, buf, buf.length, null)) return [];
    const listed = Math.min(buf.readUInt32LE(4), MAX_LISTED);
    const pids: number[] = [];
    for (let i = 0; i < listed; i++) pids.push(Number(buf.readBigUInt64LE(8 + i * 8)));
    return pids;
  };

  return {
    memberPids,
    assign(pid: number): boolean {
      if (!job || !Number.isInteger(pid) || pid <= 0) return false;
      const proc = api.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
      if (!proc) return false;
      try { return Boolean(api.AssignProcessToJobObject(job, proc)); }
      finally { api.CloseHandle(proc); }
    },
    killConsoleMembers(): number {
      let killed = 0;
      for (const pid of memberPids()) {
        if (pid === process.pid) continue;
        const proc = api.OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if (!proc) continue;
        try {
          const path = imagePath(api, proc);
          // Unknown image → leave it; only a confirmed console program dies.
          if (path && imageSubsystem(path) === IMAGE_SUBSYSTEM_WINDOWS_CUI && api.TerminateProcess(proc, 1)) killed++;
        } finally {
          api.CloseHandle(proc);
        }
      }
      return killed;
    },
    close(): void {
      if (!job) return;
      api.CloseHandle(job);
      job = null;
    },
  };
}

export interface UsageRead {
  processes: ProcessUsage[];
  /** `memory` is the private working set for every process. */
  exact: boolean;
}

interface Counters { workingSet: number; commit: number; privateWs: number | null }

function memoryCounters(api: Win32, proc: unknown): Counters | null {
  // _EX2 (adds PrivateWorkingSetSize) first; older Windows rejects the size
  // or leaves the extra field alone, so fall back to _EX and the working set.
  const buf = Buffer.alloc(PMC_EX2_SIZE, 0xff);
  buf.writeUInt32LE(PMC_EX2_SIZE, 0);
  let ex2 = Boolean(api.K32GetProcessMemoryInfo(proc, buf, PMC_EX2_SIZE));
  if (!ex2) {
    buf.fill(0xff);
    buf.writeUInt32LE(PMC_EX_SIZE, 0);
    if (!api.K32GetProcessMemoryInfo(proc, buf, PMC_EX_SIZE)) return null;
  }
  const privateWs = ex2 ? buf.readBigUInt64LE(PMC_PRIVATE_WORKING_SET) : UNTOUCHED;
  if (privateWs === UNTOUCHED) ex2 = false;
  return {
    workingSet: Number(buf.readBigUInt64LE(PMC_WORKING_SET)),
    commit: Number(buf.readBigUInt64LE(PMC_PRIVATE_USAGE)),
    privateWs: ex2 ? Number(privateWs) : null,
  };
}

/**
 * Memory of the given processes, read-only (PROCESS_QUERY_LIMITED_INFORMATION).
 * Processes that exited or can't be opened are left out. Returns null
 * where unsupported (non-Windows, FFI load failure).
 */
export function readProcessUsage(pids: readonly number[]): UsageRead | null {
  const api = loadWin32();
  if (!api) return null;
  const rows: { pid: number; name: string; gui: boolean; c: Counters }[] = [];
  for (const pid of new Set(pids)) {
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const proc = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (!proc) continue;
    try {
      // An exited process stays openable while anyone holds a handle to it.
      const code = [0];
      if (!api.GetExitCodeProcess(proc, code) || code[0] !== STILL_ACTIVE) continue;
      const c = memoryCounters(api, proc);
      if (!c) continue;
      const path = imagePath(api, proc);
      rows.push({
        pid, c,
        name: path ? basename(path) : '',
        gui: path ? imageSubsystem(path) === IMAGE_SUBSYSTEM_WINDOWS_GUI : false,
      });
    } finally {
      api.CloseHandle(proc);
    }
  }
  // One measure for every row, so totals add up like for like.
  const exact = rows.every((r) => r.c.privateWs !== null);
  return {
    exact,
    processes: rows.map((r) => ({
      pid: r.pid, name: r.name, gui: r.gui, commit: r.c.commit,
      memory: exact ? r.c.privateWs! : r.c.workingSet,
    })),
  };
}

export interface ProcessName {
  pid: number;
  /** Executable file name; '' when unreadable. */
  name: string;
  /** A window program (see ProcessUsage.gui). */
  gui: boolean;
}

/**
 * Which of the given processes still run and what they are, read-only like
 * readProcessUsage but without the memory counters: cheap enough for the
 * background-mark scan every few seconds. Returns null where unsupported.
 */
export function readProcessNames(pids: readonly number[]): ProcessName[] | null {
  const api = loadWin32();
  if (!api) return null;
  const out: ProcessName[] = [];
  for (const pid of new Set(pids)) {
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const proc = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (!proc) continue;
    try {
      const code = [0];
      if (!api.GetExitCodeProcess(proc, code) || code[0] !== STILL_ACTIVE) continue;
      const path = imagePath(api, proc);
      out.push({
        pid,
        name: path ? basename(path) : '',
        gui: path ? imageSubsystem(path) === IMAGE_SUBSYSTEM_WINDOWS_GUI : false,
      });
    } finally {
      api.CloseHandle(proc);
    }
  }
  return out;
}

/** Test seam: the PE-header reader. */
export const __test = { imageSubsystem };
