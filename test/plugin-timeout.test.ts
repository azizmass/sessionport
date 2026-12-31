import { execFile } from 'child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

const REPO = resolve(import.meta.dirname, '..');

// Waits out the real load limit, so it has its own file: vitest runs files in parallel.
it('gives up on a plugin that never finishes loading', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sp-hang-'));
  try {
    const plugins = join(home, '.config', 'sessionport', 'plugins');
    mkdirSync(plugins, { recursive: true });
    cpSync(join(REPO, 'test/fixtures/claude-projects'), join(home, '.claude', 'projects'), { recursive: true });
    writeFileSync(join(plugins, 'hang.mjs'), 'await new Promise(() => {}); export default {};');
    const { error, out, err } = await new Promise<{ error: Error | null; out: string; err: string }>((done) => {
      execFile(
        process.execPath,
        ['--import', 'tsx', join(REPO, 'src/cli/index.ts'), 'list', 'claude'],
        { cwd: REPO, env: { ...process.env, HOME: home } },
        (error, out, err) => done({ error, out, err }),
      );
    });
    expect(error).toBeNull();
    expect(err).toContain('Skipped plugin hang.mjs: did not load within 5 s');
    expect(out).toContain('CLAUDE sessions:');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
