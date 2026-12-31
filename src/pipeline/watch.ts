import { readFileSync, realpathSync, watch, type FSWatcher } from 'fs';
import { basename, dirname } from 'path';
import { parseConfig, type PipelineConfig, type Schedule } from './config.js';

const HOUR = 3_600_000;
const INTERVALS: Record<Schedule, number> = { hourly: HOUR, daily: 24 * HOUR, weekly: 7 * 24 * HOUR };

const DEBOUNCE_MS = 300;
// Timers stand still while a laptop sleeps, so the clock is checked instead of waiting a day in one go.
const TICK_MS = 60_000;

export interface WatchOptions {
  signal: AbortSignal;
  run: (config: PipelineConfig) => Promise<unknown>;
  /** Told about a config that cannot be used. The previous one stays in force. */
  onError: (message: string) => void;
}

/**
 * Runs now, whenever the config changes, and on its schedule, one run at a time,
 * until the signal aborts. Throws when the config is invalid to begin with.
 */
export async function watchPipeline(path: string, { signal, run, onError }: WatchOptions): Promise<void> {
  let text = readFileSync(path, 'utf-8');
  let config = parseConfig(text, path);
  let nextRun = 0;
  let lastError = '';

  let wake = () => {};
  const wakeNow = () => wake();
  signal.addEventListener('abort', wakeNow);

  // Editors replace the file, which a watch on the file itself would not survive.
  const file = realpathSync(path);
  let debounce: NodeJS.Timeout | undefined;
  let watcher: FSWatcher | undefined;
  const unwatched = (err: Error) =>
    onError(`Cannot watch ${dirname(file)}: ${err.message}. Checking the config once a minute instead.`);
  try {
    watcher = watch(dirname(file), (_event, name) => {
      if (name && name !== basename(file)) return;
      clearTimeout(debounce);
      debounce = setTimeout(wakeNow, DEBOUNCE_MS);
    });
    watcher.on('error', unwatched);
  } catch (err) {
    unwatched(err as Error);
  }

  try {
    while (!signal.aborted) {
      try {
        const now = readFileSync(path, 'utf-8');
        if (now !== text) {
          text = now;
          config = parseConfig(text, path);
          nextRun = 0;
        }
        lastError = '';
      } catch (err) {
        const { message } = err as Error;
        if (message !== lastError) onError(message);
        lastError = message;
      }

      if (Date.now() >= nextRun) {
        const started = Date.now();
        await run(config);
        const { schedule } = config.sync ?? {};
        nextRun = schedule ? started + INTERVALS[schedule] : Infinity;
        continue;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(TICK_MS, nextRun - Date.now()));
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  } finally {
    clearTimeout(debounce);
    watcher?.close();
    signal.removeEventListener('abort', wakeNow);
  }
}
