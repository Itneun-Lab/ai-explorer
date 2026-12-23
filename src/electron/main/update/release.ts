/**
 * What the app looks for on GitHub: the latest release of the public
 * repository, with an installer and its `.sha256` beside it. Pure functions;
 * fetching is in updater.ts.
 */

const REPO = 'Itneun-Lab/ai-explorer';
/** Shown to the user, opened in the browser. */
export const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;
const API_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`;
const PAGE_PREFIX = `https://github.com/${REPO}/releases/`;

/** Largest installer accepted (3.5.77 is about 100 MB). */
export const MAX_INSTALLER_BYTES = 400 * 1024 * 1024;

export interface UpdateSource {
  apiUrl: string;
  /** A download address the release may name. */
  allows(url: string): boolean;
  /** An address a redirect may end at. */
  allowsFinal(url: string): boolean;
  test: boolean;
}

export interface Release {
  version: string;
  installerName: string;
  installerUrl: string;
  shaUrl: string;
  size: number;
  /** The release's own page (what changed). */
  pageUrl: string;
}

function isLoopbackHttp(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

function isHttps(url: string): boolean {
  try { return new URL(url).protocol === 'https:'; } catch { return false; }
}

/** GitHub, or — for tests — a server on this PC (`AI_EXPLORER_UPDATE_URL`).
 *  Any other value of the variable is ignored: it must not be a way to have
 *  the app install something from elsewhere. */
export function updateSource(env: Record<string, string | undefined> = process.env): UpdateSource {
  const override = env['AI_EXPLORER_UPDATE_URL'];
  if (override && isLoopbackHttp(override)) {
    return { apiUrl: override, allows: isLoopbackHttp, allowsFinal: isLoopbackHttp, test: true };
  }
  return {
    apiUrl: API_URL,
    allows: (url) => url.startsWith(DOWNLOAD_PREFIX),
    allowsFinal: isHttps,
    test: false,
  };
}

interface Version { parts: [number, number, number]; pre: boolean }

/** `3.5.78`, `v3.5.78` or `3.5.78-rc.1`; null for anything else. */
export function parseVersion(text: string): Version | null {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(-[0-9A-Za-z.-]+)?$/.exec(text.trim());
  if (!m) return null;
  return { parts: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] !== undefined };
}

/** Whether `candidate` is newer than `current`, by number (3.5.100 > 3.5.78).
 *  A test version (3.5.78-rc.1) is older than its final (3.5.78). */
export function isNewer(candidate: string, current: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    const d = a.parts[i as 0 | 1 | 2] - b.parts[i as 0 | 1 | 2];
    if (d !== 0) return d > 0;
  }
  return b.pre && !a.pre;
}

export function installerNameOf(version: string): string {
  return `AIExplorer-Setup-${version}-x64.exe`;
}

/** The release in GitHub's answer, or null when it isn't one the app can
 *  install: no final version tag, or the installer or its `.sha256` is not
 *  (or not yet) uploaded. */
export function parseRelease(json: unknown, source: UpdateSource): Release | null {
  if (!json || typeof json !== 'object') return null;
  const r = json as { tag_name?: unknown; html_url?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown };
  if (r.draft === true || r.prerelease === true) return null;
  if (typeof r.tag_name !== 'string' || !Array.isArray(r.assets)) return null;
  const v = parseVersion(r.tag_name);
  if (!v || v.pre) return null;
  const version = v.parts.join('.');
  const name = installerNameOf(version);
  const find = (want: string): { url: string; size: number } | null => {
    for (const a of r.assets as { name?: unknown; browser_download_url?: unknown; size?: unknown }[]) {
      if (a?.name !== want || typeof a.browser_download_url !== 'string') continue;
      if (!source.allows(a.browser_download_url)) return null;
      return { url: a.browser_download_url, size: typeof a.size === 'number' ? a.size : 0 };
    }
    return null;
  };
  const exe = find(name);
  const sha = find(`${name}.sha256`);
  if (!exe || !sha || exe.size <= 0 || exe.size > MAX_INSTALLER_BYTES) return null;
  return {
    version,
    installerName: name,
    installerUrl: exe.url,
    shaUrl: sha.url,
    size: exe.size,
    pageUrl: typeof r.html_url === 'string' && r.html_url.startsWith(PAGE_PREFIX) ? r.html_url : RELEASES_PAGE,
  };
}

/** The hash in a `.sha256` file: `<hash>` or `<hash>  <file name>`. A line
 *  that names another file is not ours. */
export function parseSha256(text: string, fileName: string): string | null {
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})(?:\s+\*?(.+?))?\s*$/.exec(line.trim());
    if (m && (m[2] === undefined || m[2] === fileName)) return m[1]!.toLowerCase();
  }
  return null;
}
