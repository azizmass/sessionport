import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

const REPO = resolve(import.meta.dirname, '..');
const EXPORT = 'sources:\n  - tool: claude\n    export:\n      - to: markdown\n        dir: ./docs\n';
let home: string;
let config: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sp-run-cli-'));
  cpSync(join(REPO, 'test/fixtures/claude-projects'), join(home, '.claude', 'projects'), { recursive: true });
  config = join(home, 'sessionport.yaml');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function cli(...args: string[]) {
  const loader = join(REPO, 'node_modules/tsx/dist/loader.mjs');
  const child = spawn(process.execPath, ['--import', loader, join(REPO, 'src/cli/index.ts'), ...args], {
    cwd: home,
    env: { ...process.env, HOME: home },
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exit = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
  return { child, exit, out: () => out };
}

it('validates, runs, and tells a failure by its exit code', async () => {
  const missing = cli('run');
  expect(await missing.exit).toBe(1);
  expect(missing.out()).toContain('No config at');

  writeFileSync(join(home, 'invalid.yaml'), 'sources:\n  - tool: nope\n    export: []\n');
  writeFileSync(join(home, 'failing.yaml'), 'sources:\n  - tool: opencode\n    import:\n      - from: claude\n');
  writeFileSync(config, EXPORT);
  const invalid = cli('validate', '--config', 'invalid.yaml');
  const failing = cli('run', '--config', 'failing.yaml');
  const ok = cli('run');
  expect(await Promise.all([invalid.exit, failing.exit, ok.exit])).toEqual([1, 1, 0]);
  expect(invalid.out()).toContain('invalid.yaml:2');
  expect(failing.out()).toContain('OpenCode database not found');
  expect(ok.out()).toContain('written');
}, 20_000);

it('knows about sessions imported by hand', async () => {
  // Its id differs inside the file, and the listed one counts.
  const byHand = cli('import', 'claude', 'claude-test', 'codex');
  expect(await byHand.exit).toBe(0);
  writeFileSync(config, 'sources:\n  - tool: codex\n    import:\n      - from: claude\n');
  const run = cli('run');
  expect(await run.exit).toBe(0);
  expect(run.out()).toContain('1 unchanged');
}, 20_000);

it('stops watching on Ctrl+C', async () => {
  writeFileSync(config, EXPORT);
  const watching = cli('run', '--watch');
  await vi.waitFor(() => expect(watching.out()).toContain('Watching'), { timeout: 10_000 });
  watching.child.kill('SIGINT');
  expect(await watching.exit).toBe(0);
}, 20_000);
