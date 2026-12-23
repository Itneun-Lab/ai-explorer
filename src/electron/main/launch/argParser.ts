import { app } from 'electron';
import type { LaunchArgs } from '../../shared/launchArgs';
import { SUPPORTED_TOOLS } from '../../../daemon/config/Config';

/**
 * Parses process.argv (or a second-instance commandLine) into LaunchArgs.
 * Pure function: no side effects, no global state.
 *
 * Supported CLI usage:
 *   ai-explorer --cwd <path> --tool <toolName>
 *   ai-explorer <path>                         (positional fallback)
 */
export function parseArgs(args: string[]): LaunchArgs {
  if (!args || !Array.isArray(args)) {
    return { cwd: null, tool: null };
  }

  const exePath = app.getPath('exe');
  let launchCwd: string | null = null;
  let launchTool: string | null = null;

  const clean = (value: string): string => value.replace(/^"+|"+$/g, '').trim();
  const isExecutableArg = (value: string): boolean => {
    const normalized = clean(value);
    return (
      !normalized ||
      normalized === exePath ||
      normalized.includes('electron.exe') ||
      normalized.endsWith('index.js') ||
      normalized.endsWith('app.asar') ||
      normalized === '.'
    );
  };

  const normalizeTool = (value: string | null): string | null => {
    if (!value) return null;
    const normalized = clean(value).toLowerCase();
    return SUPPORTED_TOOLS.includes(normalized as (typeof SUPPORTED_TOOLS)[number])
      ? normalized
      : null;
  };

  const parseTokenArray = (tokens: string[]): LaunchArgs => {
    let parsedCwd: string | null = null;
    let parsedTool: string | null = null;
    let parsedPositionalCwd: string | null = null;

    for (let i = 0; i < tokens.length; i += 1) {
      const current = clean(tokens[i] ?? '');
      if (!current || isExecutableArg(current)) continue;

      if (current === '--cwd') {
        const next = clean(tokens[i + 1] ?? '');
        if (next && !next.startsWith('--') && !isExecutableArg(next)) {
          parsedCwd = next;
          i += 1;
        }
        continue;
      }

      if (current === '--tool') {
        const next = clean(tokens[i + 1] ?? '');
        if (next && !next.startsWith('--')) {
          parsedTool = normalizeTool(next);
          i += 1;
        }
        continue;
      }

      if (!current.startsWith('--')) {
        const bareTool = normalizeTool(current);
        if (bareTool && !parsedTool) {
          parsedTool = bareTool;
          continue;
        }

        if (!parsedPositionalCwd) {
          parsedPositionalCwd = current;
        }
      }
    }

    return {
      cwd: parsedCwd ?? parsedPositionalCwd,
      tool: parsedTool,
    };
  };

  const extractEmbeddedFlag = (input: string, flag: '--cwd' | '--tool'): string | null => {
    const escapedFlag = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`${escapedFlag}\\s+(?:"([^"]+)"|([^\\s]+))`, 'i').exec(input);
    return clean(match?.[1] ?? match?.[2] ?? '');
  };

  const direct = parseTokenArray(args);
  launchCwd = direct.cwd;
  launchTool = direct.tool;

  if (!launchCwd || !launchTool) {
    const embeddedSegments = args.filter((value) => value.includes('--cwd') || value.includes('--tool'));
    const embeddedSource = embeddedSegments.join(' ').trim();

    if (embeddedSource) {
      const embeddedCwd = extractEmbeddedFlag(embeddedSource, '--cwd');
      const embeddedTool = normalizeTool(extractEmbeddedFlag(embeddedSource, '--tool'));

      launchCwd = launchCwd ?? embeddedCwd;
      launchTool = launchTool ?? embeddedTool;
    }
  }

  return { cwd: launchCwd, tool: launchTool };
}
