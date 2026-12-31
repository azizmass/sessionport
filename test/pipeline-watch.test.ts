import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { watchPipeline } from '../src/pipeline/watch.js';

const EXPORT = 'sources:\n  - tool: claude\n    export:\n      - to: markdown\n        dir: ./docs\n';
let home: string;
let config: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sp-watch-'));
  config = join(home, 'sessionport.yaml');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const start = (run: (dir: string) => Promise<void> | void) => {
  const abort = new AbortController();
  const errors: string[] = [];
  const done = watchPipeline(config, {
    signal: abort.signal,
    onError: (m) => errors.push(m),
    run: async (c) => run(c.sources[0].export[0].dir),
  });
  return { abort, errors, done };
};
const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), { timeout: 4000, interval: 20 });

it('reruns for a replaced config, one run at a time, and keeps the last good one', async () => {
  writeFileSync(config, EXPORT);
  const dirs: string[] = [];
  let active = 0;
  let most = 0;
  const { abort, errors, done } = start(async (dir) => {
    most = Math.max(most, ++active);
    await new Promise((r) => setTimeout(r, 400));
    dirs.push(dir);
    active--;
  });
  const replace = (text: string) => {
    writeFileSync(config + '.tmp', text);
    renameSync(config + '.tmp', config);
  };
  // Changed while the first run is still going.
  await new Promise((r) => setTimeout(r, 50));
  replace(EXPORT.replace('./docs', './second'));
  await until(() => dirs.length === 2);
  replace('sources: 5\n');
  await until(() => errors.length === 1);
  expect(errors[0]).toContain('sessionport.yaml:1');
  expect(dirs).toHaveLength(2);
  replace(EXPORT.replace('./docs', './third'));
  await until(() => dirs.length === 3);
  abort.abort();
  await done;
  expect(dirs).toEqual(['docs', 'second', 'third'].map((d) => join(home, d)));
  expect(most).toBe(1);
});

it('runs again on its schedule', async () => {
  writeFileSync(config, `${EXPORT}\nsync:\n  schedule: hourly\n`);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    let runs = 0;
    const { abort, done } = start(() => void runs++);
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(runs).toBe(2);
    abort.abort();
    await done;
  } finally {
    vi.useRealTimers();
  }
});
