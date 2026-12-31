import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile, execFileSync } from 'child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { installPlugin } from '../src/plugins/loader.js';

const REPO = resolve(import.meta.dirname, '..');

let home: string;
let plugins: string;
let registry: Server;
let env: NodeJS.ProcessEnv;

/** The real CLI in its own process and home; async so the fake registry here can answer it. */
function cli(this: NodeJS.ProcessEnv | void, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', join(REPO, 'src/cli/index.ts'), ...args],
      { cwd: REPO, env: { ...env, ...this } },
      (error, out, err) => done({ code: error ? Number(error.code) : 0, out, err }),
    );
  });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'sp-plugins-'));
  plugins = join(home, '.config', 'sessionport', 'plugins');
  mkdirSync(plugins, { recursive: true });
  cpSync(join(REPO, 'test/fixtures/claude-projects'), join(home, '.claude', 'projects'), { recursive: true });
  mkdirSync(join(home, 'notes'));
  writeFileSync(join(home, 'notes', 'todo.txt'), 'buy milk');

  // An ES-module-only package, with an install script that must not run.
  const pkg = join(home, 'pkg');
  mkdirSync(pkg);
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({
      name: '@acme/sp-shout',
      version: '1.0.0',
      type: 'module',
      exports: { import: './main.js' },
      scripts: { postinstall: 'touch "$HOME/script-ran"' },
    }),
  );
  writeFileSync(
    join(pkg, 'main.js'),
    `export default { name: 'shout', renderers: [{ target: 'shout', extension: 'txt', render: (s) => s.title.toUpperCase() }] };`,
  );
  execFileSync('npm', ['pack', '--silent'], { cwd: pkg, env: { ...process.env, HOME: home } });
  const tarball = readFileSync(join(pkg, readdirSync(pkg).find((f) => f.endsWith('.tgz'))!));

  registry = createServer((req, res) => {
    const base = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
    if (req.url === '/shout.tgz') return res.end(tarball);
    if (decodeURIComponent(req.url!) !== '/@acme/sp-shout') return res.writeHead(404).end('{}');
    const version = { name: '@acme/sp-shout', version: '1.0.0', hasInstallScript: true, dist: { tarball: `${base}/shout.tgz` } };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name: '@acme/sp-shout', 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': version } }));
  });
  await new Promise<void>((ready) => registry.listen(0, '127.0.0.1', ready));
  env = {
    ...process.env,
    HOME: home,
    npm_config_registry: `http://127.0.0.1:${(registry.address() as AddressInfo).port}/`,
    // Settings a user may have that would send the package somewhere else.
    npm_config_global: 'true',
    npm_config_location: 'global',
    npm_config_save_dev: 'true',
    npm_config_dry_run: 'true',
    npm_config_cache: join(home, '.npm'),
  };
}, 30_000);

afterAll(() => {
  registry?.close();
  rmSync(home, { recursive: true, force: true });
});

describe('plugins', () => {
  it('rejects anything but a registry package name', async () => {
    for (const spec of ['-g', '--prefix=/', '../evil', '/tmp/x', 'a b', 'git+https://x/y', 'user/repo', 'x@npm:y', 'x; ls', '']) {
      await expect(installPlugin(spec)).rejects.toThrow('Not an npm package name');
    }
  });

  it('runs the example plugin and skips broken neighbours', async () => {
    copyFileSync(join(REPO, 'docs/plugins/example.mjs'), join(plugins, 'example.mjs'));
    writeFileSync(join(plugins, 'broken.mjs'), 'throw new Error("boom")');

    const [list, notes, analyzed, exported, version] = await Promise.all([
      cli('plugin', 'list'),
      cli('list', 'notes'),
      cli('analyze', 'messages', 'notes'),
      cli('export', 'notes', 'todo.txt', '--to', 'text', '--out', join(home, 'out')),
      cli('--version'),
    ]);

    expect(list.out).toContain('example  (example.mjs)\n  readers: notes; renderers: text; analyzers: messages');
    expect(list.out).toContain('❌ broken.mjs\n  boom');
    expect(notes).toMatchObject({ code: 0, err: 'Skipped plugin broken.mjs: boom\n' });
    expect(notes.out).toContain('todo.txt');
    expect(JSON.parse(analyzed.out)).toEqual({ notes: { sessions: 1, messages: 1 } });
    expect(exported.code).toBe(0);
    expect(readFileSync(/Written: (.+)/.exec(exported.out)![1], 'utf-8')).toBe('user: buy milk');
    expect(version.err).toBe('');
  }, 30_000);

  it('gives up on a plugin that never finishes loading', async () => {
    const file = join(plugins, 'hang.mjs');
    writeFileSync(file, 'await new Promise(() => {}); export default {};');
    const { code, out, err } = await cli('list', 'notes');
    rmSync(file);
    expect(code).toBe(0);
    expect(err).toContain('Skipped plugin hang.mjs: did not load within 5 s');
    expect(out).toContain('todo.txt');
  }, 30_000);

  it('finishes the command when a plugin leaves a timer or a rejected promise behind', async () => {
    const files = {
      'timer.mjs': 'setInterval(() => {}, 1000); throw new Error("late");',
      'stray.mjs': 'Promise.reject(new Error("stray")); export default { name: "stray", analyzers: [{ name: "stray", analyze() {} }] };',
    };
    for (const [name, code] of Object.entries(files)) writeFileSync(join(plugins, name), code);
    const { code, out, err } = await cli('list', 'notes');
    expect(code).toBe(0);
    expect(out).toContain('todo.txt');
    expect(err).toContain('Skipped plugin timer.mjs: late');

    // Importing this one ends the process, so it has to be removable without that.
    writeFileSync(join(plugins, 'exits.mjs'), 'process.exit(0)');
    expect((await cli('plugin', 'remove', 'exits.mjs')).out).toContain('Disabled exits.mjs');
    rmSync(join(plugins, 'timer.mjs'));
    rmSync(join(plugins, 'stray.mjs'));
  }, 30_000);

  it('writes one file per session when ids only differ late', async () => {
    writeFileSync(join(home, 'notes', 'meeting-2026-01.txt'), 'a');
    writeFileSync(join(home, 'notes', 'meeting-2026-02.txt'), 'b');
    const dir = join(home, 'all');
    expect((await cli('export-all', 'notes', '--out', dir)).code).toBe(0);
    expect(readdirSync(dir)).toHaveLength(3);
  }, 30_000);

  it('reports a plugins directory it cannot read, and carries on', async () => {
    const other = mkdtempSync(join(tmpdir(), 'sp-plugins-bad-'));
    mkdirSync(join(other, '.config', 'sessionport'), { recursive: true });
    writeFileSync(join(other, '.config', 'sessionport', 'plugins'), '');
    const { code, err } = await cli.call({ HOME: other }, 'list', 'claude');
    rmSync(other, { recursive: true, force: true });
    expect(code).toBe(0);
    expect(err).toContain('Skipped plugin');
  }, 30_000);

  it('installs a package without running its scripts, uses it, and removes it', async () => {
    const installed = await cli('plugin', 'install', '@acme/sp-shout');
    expect(installed.err).toContain('full user rights');
    expect(installed.out).toContain('Installed shout (@acme/sp-shout)\n   renderers: shout');
    expect(existsSync(join(home, 'script-ran'))).toBe(false);

    const exported = await cli('export', 'claude', 'claude-noisy', '--to', 'shout', '--out', join(home, 'out'));
    expect(exported.code).toBe(0);
    expect(readFileSync(/Written: (.+)/.exec(exported.out)![1], 'utf-8')).toBe('FIX THE SESSION LIST TITLES');

    expect((await cli('plugin', 'remove', 'shout')).code).toBe(0);
    expect((await cli('plugin', 'list')).out).not.toContain('shout');
    expect(existsSync(join(plugins, 'node_modules', '@acme', 'sp-shout'))).toBe(false);
  }, 60_000);

  it('keeps the file of a removed local plugin, and fails on unknown names', async () => {
    const removed = await cli('plugin', 'remove', 'broken.mjs');
    expect(removed.code).toBe(0);
    expect(existsSync(join(plugins, 'broken.mjs.removed'))).toBe(true);
    expect((await cli('plugin', 'remove', 'nope')).code).toBe(1);
    const unknown = await cli('export', 'claude', 'claude-noisy', '--to', 'nope');
    expect(unknown).toMatchObject({ code: 1 });
    expect(unknown.err).toContain('Unknown target: nope. Use: json, markdown');
  }, 30_000);
});
