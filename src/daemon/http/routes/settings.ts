import type { FastifyInstance } from 'fastify';
import { mkdirSync, accessSync, constants } from 'node:fs';
import { win32 } from 'node:path';
import { Config, configRestoredAtStart, retiredTools, type ConfigData } from '../../config/Config.js';
import {
  SETTING_KEYS, SETTINGS, type SettingsSnapshot, type SettingsUpdateResult, type UserSettings,
} from '../../../shared/settings.js';
import { isAutoUpdateEnabled } from '../../util/cliAutoUpdate.js';
import type { CliUpdateNotice } from '../../util/cliUpdateNotice.js';

export interface SettingsRoutesDeps {
  configPath: string;
  /** Mutable view onto the live ConfigData so other subsystems see changes. */
  config: ConfigData;
  /** Called after dataPath / dataPathConfirmed changed, so the data-folder
   *  banner follows the new folder at once. */
  onDataPathChanged?: () => void;
  /** This start's one-time CLI update notice; answered through PUT. */
  cliUpdateNotice?: CliUpdateNotice;
  /** CLI 상태 신호 is on but aie-signal.exe is gone (CliSignalSetup.exeMissing). */
  cliSignalsMissing?: () => boolean;
}

export function registerSettingsRoutes(f: FastifyInstance, deps: SettingsRoutesDeps): void {
  f.get('/api/settings', async () => ({
    ...Object.fromEntries(SETTING_KEYS.filter((k) => k !== 'cliUpdateNoticeSeen').map((k) => [k, deps.config[k]])),
    dataPath: deps.config.dataPath,
    // Not a setting: CLIs left alone at this start until the notice that
    // their startup update now works is answered (util/cliUpdateNotice.ts).
    cliUpdateNotice: deps.cliUpdateNotice?.get() ?? undefined,
    // Not a setting: the signals are on but their helper exe is gone.
    cliSignalsMissing: deps.cliSignalsMissing?.() ? true : undefined,
    // Not a setting: this start restored config.json from its backup.
    configRestored: configRestoredAtStart() ?? undefined,
    // Not a setting: tools this install doesn't offer or open (an install
    // made after the app became AI-only; empty for everyone before).
    retiredTools: [...retiredTools(deps.config)],
  }) satisfies { [K in keyof SettingsSnapshot]: SettingsSnapshot[K] | undefined });

  f.put<{ Body: Partial<UserSettings> }>(
    '/api/settings',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: Object.fromEntries(SETTING_KEYS.map((k) => [k, SETTINGS[k].schema])),
        },
      },
    },
    async (req, reply) => {
      const patch = { ...req.body };
      // Settings no longer shows OpenCode, so the window leaves it out; the
      // saved entry stays as it was (cliOptions is replaced as a whole).
      const keptOpencode = deps.config.cliOptions?.opencode;
      if (patch.cliOptions && !Object.hasOwn(patch.cliOptions, 'opencode') && keptOpencode) {
        patch.cliOptions = { ...patch.cliOptions, opencode: keptOpencode };
      }
      const retired = retiredTools(deps.config);
      const retiredPane = Object.values(patch.paneAssignments ?? {}).find((t) => retired.includes(t));
      if (retiredPane) return reply.code(400).send({ error: 'tool-retired', tool: retiredPane });
      if (patch.dataPath !== undefined) {
        // A relative path would be made under the daemon's own cwd (as fs.ts
        // refuses too). The app is Windows-only, so Windows rules.
        if (!win32.isAbsolute(patch.dataPath)) {
          return reply.code(400).send({ error: '데이터 폴더는 절대 경로여야 합니다 (예: C:\\ai-explorer)' });
        }
        try {
          mkdirSync(patch.dataPath, { recursive: true });
          accessSync(patch.dataPath, constants.W_OK);
        } catch (err) {
          return reply.code(400).send({ error: `dataPath not writable: ${(err as Error).message}` });
        }
      }
      // Switching 자동 업데이트 yourself answers the notice as well: the
      // choice it asks for is made. (Saving 설정 with it unchanged is not.)
      if (patch.autoUpdateCli !== undefined &&
          isAutoUpdateEnabled(patch.autoUpdateCli) !== isAutoUpdateEnabled(deps.config.autoUpdateCli)) {
        patch.cliUpdateNoticeSeen = true;
      }
      // Turning 유휴 탭 자동 종료 on yourself, under the 대기 rules shown
      // beside it, needs no notice that it changed.
      if (patch.idleSuspendEnabled === true && deps.config.idleSuspendEnabled !== true) {
        patch.standbyNoticeSeen = true;
        patch.standbyVisibleNoticeSeen = true;
        // 보고 있는 탭도 대기 is the rule shown when it is turned on, unless
        // chosen otherwise now or before.
        if (patch.idleSuspendVisible === undefined && deps.config.idleSuspendVisible === undefined) {
          patch.idleSuspendVisible = true;
        }
      }
      // Choosing 보고 있는 탭도 대기 either way is the answer the notice asks for.
      if (patch.idleSuspendVisible !== undefined) {
        patch.standbyNoticeSeen = true;
        patch.standbyVisibleNoticeSeen = true;
      }
      const next = Config.update(deps.configPath, patch);
      Object.assign(deps.config, next);
      if (next.cliUpdateNoticeSeen === true) deps.cliUpdateNotice?.clear();
      if (patch.dataPath !== undefined || patch.dataPathConfirmed !== undefined) deps.onDataPathChanged?.();

      // The notice as it stands after this save, so the window follows the
      // daemon rather than guessing.
      return {
        ok: true,
        cliUpdateNotice: deps.cliUpdateNotice?.get() ?? null,
        // Turning the signals on (or any save) tells whether their helper is
        // there now: it can be quarantined, or restored, while the app runs.
        ...(deps.cliSignalsMissing ? { cliSignalsMissing: deps.cliSignalsMissing() } : {}),
      } satisfies SettingsUpdateResult;
    },
  );
}
