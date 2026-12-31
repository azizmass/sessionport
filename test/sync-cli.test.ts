import { execFile } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterAll, expect, it } from 'vitest';

const base = mkdtempSync(join(tmpdir(), 'sp-sync-cli-'));
const A = 'agent-a';
const B = 'agent-b';
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** The real command in its own process, which is also the only way to have two homes at once. */
function sync(machine: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = { ...process.env, HOME: join(base, machine), SESSIONPORT_ENDPOINT: pathToFileURL(join(base, 'remote')).href };
  delete (env as NodeJS.ProcessEnv).SESSIONPORT_PASSPHRASE;
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'sync', ...args], { env }, (err, stdout, stderr) =>
      resolve({ code: err ? Number(err.code) : 0, stdout, stderr }),
    );
  });
}

it('keeps the sessions of two machines that push at once, and exits 1 on a conflict', async () => {
  const file = (machine: string, id: string) => join(base, machine, `.claude/projects/-app/${id}.jsonl`);
  for (const [machine, id] of [['al', A], ['bob', B]]) {
    mkdirSync(join(base, machine, '.claude/projects/-app'), { recursive: true });
    writeFileSync(file(machine, id), machine);
  }
  mkdirSync(join(base, 'remote'));

  const [al] = await Promise.all([sync('al', 'push'), sync('bob', 'push')]);
  expect(al).toMatchObject({ code: 0, stdout: expect.stringContaining('Uploaded 1'), stderr: expect.stringContaining('unencrypted') });
  expect(readdirSync(join(base, 'remote/manifests'))).toHaveLength(2);

  writeFileSync(file('bob', A), 'unrelated');
  const [first, bad] = await Promise.all([sync('bob', 'pull'), sync('al', 'push', '--encrypt')]);
  expect(first).toMatchObject({ code: 1, stdout: expect.stringContaining(`claude/${A}`) });
  expect(bad).toMatchObject({ code: 1, stderr: expect.stringContaining('SESSIONPORT_PASSPHRASE') });
  expect(readFileSync(file('bob', A), 'utf-8')).toBe('unrelated');
  expect((await sync('al', 'pull')).code).toBe(0);
  expect(readFileSync(file('al', B), 'utf-8')).toBe('bob');
}, 30_000);
