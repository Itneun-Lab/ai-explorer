/*
 * aie-signal.exe: hands one CLI signal to the AI Explorer daemon.
 *
 * Started by the CLIs themselves (claude hook, codex notify, agy title
 * command), once per signal, agy about twice a second, so it must start fast
 * and must never hold the CLI up. Design: docs/superpowers/specs/2026-12-15-cli-signals-design.md
 *
 *   aie-signal <cli> <event>            claude / agy: the JSON arrives on stdin
 *   aie-signal codex notify <json>      codex: the JSON is the last argument
 *
 * Environment (set by the daemon for each tab):
 *   AIE_SIGNAL_PIPE   \\.\pipe\ai-explorer-signal-<random>, opened per run
 *   AIE_TAB_ID        the tab this CLI runs in
 *   AIE_SIGNAL_CHAIN  the user's own command to call after ours: a JSON array
 *                     of strings (an argument list) or one JSON string (a
 *                     command line for cmd.exe). codex: it gets the same
 *                     last argument, and is not called at all when cmd.exe
 *                     would read that argument (runs_in_cmd). agy: it gets
 *                     the same stdin and its stdout becomes ours (the window
 *                     title).
 *
 * Writes one line {"tab","cli","ev","t","data"} to the pipe, waits at most
 * CONNECT_MS for the daemon, and always exits 0: a missing or stuck daemon
 * is never the CLI's problem. Prints nothing itself (agy takes stdout as the
 * title).
 *
 * Build: scripts/build-aie-signal.mjs (MSVC, static CRT, kernel32 only).
 */
#define WIN32_LEAN_AND_MEAN
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#include <windows.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#define CONNECT_MS 200   /* waiting for a busy pipe */
#define WRITE_MS 300     /* the daemon not reading */
#define DATA_MAX (1024 * 1024)
#define CHAIN_WAIT_MS 3000

typedef struct { char *p; size_t n, cap; int bad; } Buf;
typedef struct { wchar_t *p; size_t n, cap; int bad; } WBuf;

static void bput(Buf *b, const char *s, size_t n) {
  if (b->bad) return;
  if (b->n + n + 1 > b->cap) {
    size_t c = b->cap ? b->cap : 1024;
    while (c < b->n + n + 1) c *= 2;
    char *q = (char *)realloc(b->p, c);
    if (!q) { b->bad = 1; return; }
    b->p = q;
    b->cap = c;
  }
  memcpy(b->p + b->n, s, n);
  b->n += n;
  b->p[b->n] = 0;
}
static void bputs(Buf *b, const char *s) { bput(b, s, strlen(s)); }

static void wput(WBuf *b, const wchar_t *s, size_t n) {
  if (b->bad) return;
  if (b->n + n + 1 > b->cap) {
    size_t c = b->cap ? b->cap : 256;
    while (c < b->n + n + 1) c *= 2;
    wchar_t *q = (wchar_t *)realloc(b->p, c * sizeof(wchar_t));
    if (!q) { b->bad = 1; return; }
    b->p = q;
    b->cap = c;
  }
  memcpy(b->p + b->n, s, n * sizeof(wchar_t));
  b->n += n;
  b->p[b->n] = 0;
}
static void wputc(WBuf *b, wchar_t c) { wput(b, &c, 1); }

/* UTF-16 to UTF-8; the result is malloc'd, *n its length. */
static char *to_utf8(const wchar_t *w, size_t *n) {
  int len = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
  char *s;
  if (len <= 0) return NULL;
  s = (char *)malloc((size_t)len);
  if (!s) return NULL;
  WideCharToMultiByte(CP_UTF8, 0, w, -1, s, len, NULL, NULL);
  *n = (size_t)len - 1;
  return s;
}

/* A JSON string (quotes included) from UTF-8 bytes. */
static void jstr(Buf *b, const char *s, size_t n) {
  static const char hex[] = "0123456789abcdef";
  size_t i;
  bputs(b, "\"");
  for (i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c == '"') bputs(b, "\\\"");
    else if (c == '\\') bputs(b, "\\\\");
    else if (c == '\n') bputs(b, "\\n");
    else if (c == '\r') bputs(b, "\\r");
    else if (c == '\t') bputs(b, "\\t");
    else if (c < 0x20) {
      char u[7] = { '\\', 'u', '0', '0', hex[c >> 4], hex[c & 15], 0 };
      bputs(b, u);
    } else bput(b, s + i, 1);
  }
  bputs(b, "\"");
}

static char *wenv_utf8(const wchar_t *name, size_t *n) {
  wchar_t stackbuf[512];
  DWORD got = GetEnvironmentVariableW(name, stackbuf, 512);
  if (got == 0) return NULL;
  if (got < 512) return to_utf8(stackbuf, n);
  {
    wchar_t *big = (wchar_t *)malloc((size_t)got * sizeof(wchar_t));
    char *r;
    if (!big) return NULL;
    GetEnvironmentVariableW(name, big, got);
    r = to_utf8(big, n);
    free(big);
    return r;
  }
}

static wchar_t *wenv_dup(const wchar_t *name) {
  DWORD got = GetEnvironmentVariableW(name, NULL, 0);
  wchar_t *v;
  if (got == 0) return NULL;
  v = (wchar_t *)malloc((size_t)got * sizeof(wchar_t));
  if (!v) return NULL;
  if (GetEnvironmentVariableW(name, v, got) == 0) { free(v); return NULL; }
  return v;
}

/* All of stdin (a pipe or a file only: a console would wait for typing).
 * Reads on past DATA_MAX without keeping it, so the writer is never stuck. */
static void read_stdin(Buf *b, int *over) {
  HANDLE h = GetStdHandle(STD_INPUT_HANDLE);
  DWORD type, got;
  char tmp[8192];
  if (h == NULL || h == INVALID_HANDLE_VALUE) return;
  type = GetFileType(h);
  if (type != FILE_TYPE_PIPE && type != FILE_TYPE_DISK) return;
  for (;;) {
    if (!ReadFile(h, tmp, sizeof tmp, &got, NULL) || got == 0) break;
    if (b->n + got > DATA_MAX) { *over = 1; continue; }
    bput(b, tmp, got);
  }
}

static unsigned long long now_ms(void) {
  FILETIME ft;
  ULARGE_INTEGER u;
  GetSystemTimeAsFileTime(&ft);
  u.LowPart = ft.dwLowDateTime;
  u.HighPart = ft.dwHighDateTime;
  return (u.QuadPart - 116444736000000000ULL) / 10000ULL;
}

/* The payload as the "data" value: a JSON object on one line as it is
 * (raw CR/LF can only be whitespace between tokens), anything else as a
 * string. Nothing when it is empty or too big. */
static void put_data(Buf *out, const char *s, size_t n, int over) {
  size_t a = 0, e = n, i;
  while (a < e && (s[a] == ' ' || s[a] == '\t' || s[a] == '\r' || s[a] == '\n')) a++;
  while (e > a && (s[e - 1] == ' ' || s[e - 1] == '\t' || s[e - 1] == '\r' || s[e - 1] == '\n')) e--;
  if (over || e == a) { bputs(out, "null"); return; }
  if (s[a] == '{' && s[e - 1] == '}') {
    for (i = a; i < e; i++) {
      char c = s[i];
      if (c == '\r' || c == '\n') c = ' ';
      bput(out, &c, 1);
    }
    return;
  }
  jstr(out, s + a, e - a);
}

static void send_line(const wchar_t *pipe, const char *line, size_t n) {
  DWORD start = GetTickCount(), done = 0, el;
  HANDLE h = INVALID_HANDLE_VALUE, ev;
  OVERLAPPED ov;
  for (;;) {
    h = CreateFileW(pipe, GENERIC_WRITE, 0, NULL, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, NULL);
    if (h != INVALID_HANDLE_VALUE) break;
    if (GetLastError() != ERROR_PIPE_BUSY) return;   /* no daemon: give up */
    el = GetTickCount() - start;
    if (el >= CONNECT_MS) return;
    WaitNamedPipeW(pipe, CONNECT_MS - el);
  }
  ev = CreateEventW(NULL, TRUE, FALSE, NULL);
  if (ev) {
    memset(&ov, 0, sizeof ov);
    ov.hEvent = ev;
    if (!WriteFile(h, line, (DWORD)n, NULL, &ov)) {
      if (GetLastError() == ERROR_IO_PENDING) {
        if (WaitForSingleObject(ev, WRITE_MS) != WAIT_OBJECT_0) {
          CancelIo(h);
          GetOverlappedResult(h, &ov, &done, TRUE);
        }
      }
    }
    CloseHandle(ev);
  }
  CloseHandle(h);
}

/* -- the user's own command, called after ours -- */

/* A JSON string at *pp (just after its opening quote), as UTF-16; *pp is left
 * after the closing quote. Returns 0 when malformed. */
static int parse_jstr(const wchar_t **pp, WBuf *out) {
  const wchar_t *p = *pp;
  for (;;) {
    wchar_t c = *p++;
    if (c == 0) return 0;
    if (c == L'"') { *pp = p; return 1; }
    if (c != L'\\') { wputc(out, c); continue; }
    c = *p++;
    switch (c) {
      case L'n': wputc(out, L'\n'); break;
      case L'r': wputc(out, L'\r'); break;
      case L't': wputc(out, L'\t'); break;
      case L'b': wputc(out, L'\b'); break;
      case L'f': wputc(out, L'\f'); break;
      case L'u': {
        unsigned v = 0;
        int k;
        for (k = 0; k < 4; k++) {
          wchar_t h = *p++;
          v <<= 4;
          if (h >= L'0' && h <= L'9') v |= (unsigned)(h - L'0');
          else if (h >= L'a' && h <= L'f') v |= (unsigned)(h - L'a' + 10);
          else if (h >= L'A' && h <= L'F') v |= (unsigned)(h - L'A' + 10);
          else return 0;
        }
        wputc(out, (wchar_t)v);
        break;
      }
      case 0: return 0;
      default: wputc(out, c);   /* \" \\ \/ */
    }
  }
}

/* One argument as the CRT reads it back (CommandLineToArgvW rules). */
static void quote_arg(WBuf *out, const wchar_t *s) {
  const wchar_t *p;
  int plain = (*s != 0);
  for (p = s; *p; p++) if (*p == L' ' || *p == L'\t' || *p == L'"' || *p == L'\n') { plain = 0; break; }
  if (plain) { wput(out, s, wcslen(s)); return; }
  wputc(out, L'"');
  for (p = s;; p++) {
    size_t slashes = 0;
    while (*p == L'\\') { slashes++; p++; }
    if (*p == 0) {
      while (slashes--) { wputc(out, L'\\'); wputc(out, L'\\'); }
      break;
    }
    if (*p == L'"') {
      while (slashes--) { wputc(out, L'\\'); wputc(out, L'\\'); }
      wputc(out, L'\\');
      wputc(out, L'"');
    } else {
      while (slashes--) wputc(out, L'\\');
      wputc(out, *p);
    }
  }
  wputc(out, L'"');
}

/* cmd.exe would read this program's arguments: a batch file, or cmd itself.
 * Windows ignores spaces and dots at the end of a file name. */
static int runs_in_cmd(const wchar_t *s) {
  size_t n = wcslen(s), b = 0, i;
  while (n && (s[n - 1] == L' ' || s[n - 1] == L'.')) n--;
  for (i = 0; i < n; i++) if (s[i] == L'\\' || s[i] == L'/' || s[i] == L':') b = i + 1;
  s += b;
  n -= b;
  if (n >= 4 && (_wcsnicmp(s + n - 4, L".cmd", 4) == 0 || _wcsnicmp(s + n - 4, L".bat", 4) == 0)) return 1;
  return (n == 3 && _wcsnicmp(s, L"cmd", 3) == 0) || (n == 7 && _wcsnicmp(s, L"cmd.exe", 7) == 0);
}

/* The command line for AIE_SIGNAL_CHAIN (+ `extra`, codex's last argument).
 * `extra` holds the answer's text, which nobody checked: quote_arg is enough
 * for a program, but cmd.exe would run commands written in it, so then there
 * is no command line (0). */
static int chain_cmdline(const wchar_t *json, const wchar_t *extra, WBuf *cmd) {
  const wchar_t *p = json;
  while (*p == L' ') p++;
  if (*p == L'"') {                      /* one command line for cmd.exe */
    WBuf line = { 0 };
    wchar_t *comspec;
    if (extra) return 0;
    comspec = wenv_dup(L"ComSpec");
    p++;
    if (!parse_jstr(&p, &line) || line.bad || !line.p || line.n == 0) { free(line.p); free(comspec); return 0; }
    wputc(cmd, L'"');
    wput(cmd, comspec ? comspec : L"cmd.exe", comspec ? wcslen(comspec) : 7);
    wputc(cmd, L'"');
    wput(cmd, L" /d /s /c \"", 11);
    wput(cmd, line.p, line.n);
    wputc(cmd, L'"');
    free(line.p);
    free(comspec);
    return !cmd->bad;
  }
  if (*p != L'[') return 0;
  p++;
  {
    int count = 0;
    for (;;) {
      WBuf arg = { 0 };
      while (*p == L' ' || *p == L',') p++;
      if (*p == L']') break;
      if (*p != L'"') { free(arg.p); return 0; }
      p++;
      if (!parse_jstr(&p, &arg) || arg.bad) { free(arg.p); return 0; }
      if (count == 0 && extra && runs_in_cmd(arg.p ? arg.p : L"")) { free(arg.p); return 0; }
      if (count++) wputc(cmd, L' ');
      quote_arg(cmd, arg.p ? arg.p : L"");
      free(arg.p);
    }
    if (count == 0) return 0;
  }
  if (extra) { wputc(cmd, L' '); quote_arg(cmd, extra); }
  return !cmd->bad;
}

/* codex: stdin is none, the window is hidden. agy: `input` goes to the
 * command's stdin and its stdout is ours. Waits a bounded time. */
static void run_chain(const wchar_t *chain, const wchar_t *extra, int is_agy, const char *input, size_t input_n) {
  WBuf cmd = { 0 };
  STARTUPINFOW si;
  PROCESS_INFORMATION pi;
  HANDLE rd = NULL, wr = NULL;
  DWORD flags = CREATE_NO_WINDOW, wrote;
  BOOL ok;
  if (!chain_cmdline(chain, extra, &cmd)) { free(cmd.p); return; }
  memset(&si, 0, sizeof si);
  si.cb = sizeof si;
  if (is_agy) {
    SECURITY_ATTRIBUTES sa;
    sa.nLength = sizeof sa;
    sa.lpSecurityDescriptor = NULL;
    sa.bInheritHandle = TRUE;
    if (!CreatePipe(&rd, &wr, &sa, (DWORD)(input_n + 4096))) { free(cmd.p); return; }
    SetHandleInformation(wr, HANDLE_FLAG_INHERIT, 0);
    if (input_n) WriteFile(wr, input, (DWORD)input_n, &wrote, NULL);
    CloseHandle(wr);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = rd;
    si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  }
  ok = CreateProcessW(NULL, cmd.p, NULL, NULL, is_agy ? TRUE : FALSE, flags, NULL, NULL, &si, &pi);
  if (rd) CloseHandle(rd);
  if (ok) {
    WaitForSingleObject(pi.hProcess, CHAIN_WAIT_MS);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
  }
  free(cmd.p);
}

int wmain(int argc, wchar_t **argv) {
  Buf data = { 0 };
  const wchar_t *cli, *ev, *payload_w = NULL;
  size_t cli_n, ev_n, tab_n = 0, pipe_n = 0;
  char *cli8, *ev8, *tab8, *pipe8;
  wchar_t *chain;
  int over = 0, is_codex, is_agy;
  char tsbuf[32];

  if (argc < 3) return 0;
  cli = argv[1];
  ev = argv[2];
  is_codex = (wcscmp(cli, L"codex") == 0);
  is_agy = (wcscmp(cli, L"agy") == 0);
  if (is_codex) {
    if (argc >= 4) payload_w = argv[argc - 1];
    if (payload_w) {
      size_t n;
      char *p = to_utf8(payload_w, &n);
      if (p) { bput(&data, p, n); free(p); }
    }
  } else {
    read_stdin(&data, &over);
  }

  cli8 = to_utf8(cli, &cli_n);
  ev8 = to_utf8(ev, &ev_n);
  tab8 = wenv_utf8(L"AIE_TAB_ID", &tab_n);
  pipe8 = wenv_utf8(L"AIE_SIGNAL_PIPE", &pipe_n);

  if (cli8 && ev8 && tab8 && pipe8 && !data.bad) {
    Buf out = { 0 };
    bputs(&out, "{\"tab\":");
    jstr(&out, tab8, tab_n);
    bputs(&out, ",\"cli\":");
    jstr(&out, cli8, cli_n);
    bputs(&out, ",\"ev\":");
    jstr(&out, ev8, ev_n);
    bputs(&out, ",\"t\":");
    _ui64toa(now_ms(), tsbuf, 10);
    bputs(&out, tsbuf);
    bputs(&out, ",\"data\":");
    put_data(&out, data.p ? data.p : "", data.n, over);
    bputs(&out, "}\n");
    if (!out.bad) {
      wchar_t *pipe_w = wenv_dup(L"AIE_SIGNAL_PIPE");
      if (pipe_w) { send_line(pipe_w, out.p, out.n); free(pipe_w); }
    }
    free(out.p);
  }

  chain = wenv_dup(L"AIE_SIGNAL_CHAIN");
  if (chain && (is_codex || is_agy)) {
    run_chain(chain, is_codex ? payload_w : NULL, is_agy, data.p, over ? 0 : data.n);
  }
  return 0;
}
