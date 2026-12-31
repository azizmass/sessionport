import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach } from 'vitest';
import { pull, push, type SyncOptions } from '../src/sync/index.js';

// Importing this gives a test file two machines (homes) and one remote, fresh for every test.
export const ID = '11111111-2222-4333-8444-555555555555';
export const CLAUDE = `claude/${ID}`;
export const CODEX_ID = '019f988c-a53d-7fb3-ac51-2420d1339fe0';
export const ROLLOUT = `.codex/sessions/2026/07/25/rollout-2026-07-25T10-13-02-${CODEX_ID}.jsonl`;

export let base: string;
export let remote: string;
export let options: SyncOptions;
const env = { HOME: process.env.HOME, SESSIONPORT_PASSPHRASE: process.env.SESSIONPORT_PASSPHRASE };

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'sp-sync-'));
  remote = join(base, 'remote');
  for (const dir of ['remote', 'home.al', 'bob']) mkdirSync(join(base, dir));
  options = { endpoint: pathToFileURL(remote).href, onMessage: () => {} };
  delete process.env.SESSIONPORT_PASSPHRASE;
  use('home.al');
});
afterEach(() => {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

/** Another home directory stands in for another machine. */
export function use(machine: string): void {
  process.env.HOME = join(base, machine);
}
export const home = (path: string) => join(process.env.HOME!, path);
export const slug = () => process.env.HOME!.replace(/[^a-zA-Z0-9]/g, '-');
export const transcript = () => home(`.claude/projects/${slug()}-app/${ID}.jsonl`);
export function put(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
export const read = (path: string) => readFileSync(path, 'utf-8');

/** The same session, synced on both machines. */
export async function shared(): Promise<void> {
  put(transcript(), 'one\n');
  await push(options);
  use('bob');
  await pull(options);
}
