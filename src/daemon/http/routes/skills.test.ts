import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RulesPaths } from '../../util/agentRules.js';
import { SKILL_MARKER, type SkillTool } from '../../util/skills.js';
import { registerSkillsRoutes } from './skills.js';

let root: string;
let paths: RulesPaths;
let f: FastifyInstance;
let installed: Record<SkillTool, boolean>;
let refreshed: boolean[];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'aie-skills-routes-'));
  paths = {
    home: join(root, 'home'),
    claudeDir: join(root, 'home', '.claude'),
    codexDir: join(root, 'home', '.codex'),
    geminiDir: join(root, 'home', '.gemini'),
    opencodeDir: join(root, 'home', '.config', 'opencode'),
  };
  const bundle = join(root, 'bundle');
  mkdirSync(join(bundle, 'demo'), { recursive: true });
  writeFileSync(join(bundle, 'catalog.json'), JSON.stringify({
    group: { name: 'grp', version: '1.0.0', title: '묶음', description: 'g' },
    skills: [{ name: 'demo', title: '데모', description: 'd' }],
  }));
  writeFileSync(join(bundle, 'demo', 'SKILL.md'), '---\nname: demo\n---\n{{SKILL_DIR}} {{CLI}}\n');
  installed = { claude: true, codex: true, agy: false };
  refreshed = [];
  f = Fastify();
  registerSkillsRoutes(f, {
    bundleDir: bundle,
    backupDir: join(root, 'app', 'backups', 'skills'),
    paths: () => paths,
    availability: async (refresh) => { refreshed.push(refresh); return installed; },
  });
  await f.ready();
});
afterEach(async () => {
  await f.close();
  rmSync(root, { recursive: true, force: true });
});

const list = async () => (await f.inject({ method: 'GET', url: '/api/skills' })).json();
const post = (url: string, payload: object) => f.inject({ method: 'POST', url, payload });

describe('skills routes', () => {
  it('lists the group with a state per CLI, and refresh drops the install cache', async () => {
    const body = await list();
    expect(body.backupDir).toBe(join(root, 'app', 'backups', 'skills'));
    expect(body.group).toMatchObject({ name: 'grp', skills: [{ name: 'demo' }] });
    expect(Object.keys(body.clis)).toEqual(['claude', 'codex', 'agy']);
    expect(body.clis.agy).toMatchObject({ state: 'absent', cliInstalled: false });
    expect(body.opencodeLegacy).toBeNull();
    await f.inject({ method: 'GET', url: '/api/skills?refresh=1' });
    expect(refreshed).toEqual([false, true]);
  });

  it('applies and removes with the stateHash from the list', async () => {
    const hash = (await list()).clis.codex.stateHash;
    const r = await post('/api/skills/apply', { tool: 'codex', stateHash: hash });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, warnings: [] });
    expect(r.json().clis.codex.state).toBe('installed');
    const file = join(paths.home, '.agents', 'skills', 'grp', 'skills', 'demo', 'SKILL.md');
    expect(readFileSync(file, 'utf8')).toContain(' codex');

    const d = await post('/api/skills/remove', { tool: 'codex', stateHash: r.json().clis.codex.stateHash });
    expect(d.statusCode).toBe(200);
    expect(existsSync(file)).toBe(false);
  });

  it('answers 409 with the current state when the screen was stale', async () => {
    const r = await post('/api/skills/apply', { tool: 'claude', stateHash: 'old' });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ error: 'changed', group: { name: 'grp' } });
  });

  it('refuses a CLI that is not installed and a bad body', async () => {
    const hash = (await list()).clis.agy.stateHash;
    expect((await post('/api/skills/apply', { tool: 'agy', stateHash: hash })).statusCode).toBe(400);
    expect((await post('/api/skills/apply', { tool: 'opencode', stateHash: 'x' })).statusCode).toBe(400);
    expect((await post('/api/skills/apply', { stateHash: 'x' })).statusCode).toBe(400);
    // Fastify strips unknown fields: a path in the body is never used.
    const withPath = await post('/api/skills/apply', { tool: 'claude', stateHash: 'x', path: join(root, 'evil') });
    expect(withPath.statusCode).toBe(409);
    expect(existsSync(join(root, 'evil'))).toBe(false);
  });

  it('does not remove a folder the app did not install', async () => {
    const dir = join(paths.claudeDir, 'skills', 'grp');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), 'mine');
    const s = (await list()).clis.claude;
    expect(s.state).toBe('foreign');
    expect((await post('/api/skills/remove', { tool: 'claude', stateHash: s.stateHash })).statusCode).toBe(400);
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe('mine');
  });

  it('cleans up what an older version installed for OpenCode', async () => {
    const old = join(paths.opencodeDir, 'skills', 'demo');
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, 'SKILL.md'), 'old');
    writeFileSync(join(old, SKILL_MARKER), JSON.stringify({
      app: 'ai-explorer', name: 'demo', cli: 'opencode', version: '1.0.0', contentHash: 'x', files: {}, installedAt: '',
    }));
    const legacy = (await list()).opencodeLegacy;
    expect(legacy.folders).toHaveLength(1);
    const r = await post('/api/skills/cleanup-opencode', { stateHash: legacy.stateHash });
    expect(r.statusCode).toBe(200);
    expect(r.json().opencodeLegacy).toBeNull();
    expect(existsSync(old)).toBe(false);
    expect((await post('/api/skills/cleanup-opencode', { stateHash: r.json().clis.claude.stateHash })).statusCode).toBe(409);
  });

  it('opens only a folder, never a file with the group name', async () => {
    mkdirSync(join(paths.claudeDir, 'skills'), { recursive: true });
    writeFileSync(join(paths.claudeDir, 'skills', 'grp'), 'not a folder');
    expect((await post('/api/skills/open', { tool: 'claude' })).statusCode).toBe(404);
    expect((await post('/api/skills/open', { tool: 'opencode' })).statusCode).toBe(400);
  });

  it('says why a path with shell characters is refused', async () => {
    paths = { ...paths, home: join(root, 'a$b') };
    const s = (await list()).clis.codex;
    expect(s.notes).toContain('unsafe-path');
    const r = await post('/api/skills/apply', { tool: 'codex', stateHash: s.stateHash });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('$');
  });
});
