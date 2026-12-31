import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import type { Command } from 'commander';
import type { ImportResult } from '../importers/types.js';
import { formatSessionTime } from '../ir/normalize.js';
import type { SessionIR } from '../ir/types.js';
import { parseConfig, type PipelineConfig } from '../pipeline/config.js';
import { runPipeline, type StepResult } from '../pipeline/run.js';
import { contentHash, RunState } from '../pipeline/state.js';
import { watchPipeline } from '../pipeline/watch.js';

const MAX_LINES = 5;

// Session ids and messages come from files other programs wrote.
const printable = (text: string) => text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]+/g, ' ');

function configPath(file: string): string {
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`No config at ${path}. Pass one with --config <file>.`);
  return path;
}

function printStep({ step, counts, notes, failures }: StepResult): void {
  const done = Object.entries(counts).filter(([, n]) => n > 0).map(([outcome, n]) => `${n} ${outcome}`);
  if (failures.length) done.push(`${failures.length} failed`);
  console.log(`${failures.length ? '❌' : '✅'} ${printable(step)}: ${done.join(', ') || 'no sessions'}`);
  const list = (lines: string[], print: (line: string) => void) => {
    for (const line of lines.slice(0, MAX_LINES)) print(`   ${printable(line)}`);
    if (lines.length > MAX_LINES) print(`   ... and ${lines.length - MAX_LINES} more`);
  };
  list(notes, console.log);
  list(failures, console.error);
}

/** `tool` and `id` as the reader lists them; the ones inside the session can differ. */
export interface ImportSource {
  tool: string;
  id: string;
  session: SessionIR;
}

/**
 * Tell the run state about a session imported by hand, so that a pipeline does
 * not import it again or port the copy back. The import itself has already worked.
 */
export function rememberImport({ tool, id, session }: ImportSource, mode: string, { target, sessionId }: ImportResult): void {
  try {
    const state = new RunState();
    try {
      state.recordImport({ source: tool, id, target, mode }, contentHash(session), sessionId);
    } finally {
      state.close();
    }
  } catch (err) {
    console.error(`Could not record this import, so \`sessionport run\` may repeat it: ${(err as Error).message}`);
  }
}

async function run(file: string, { dryRun, watch }: { dryRun?: boolean; watch?: boolean }): Promise<void> {
  const path = configPath(file);
  const abort = new AbortController();
  const { signal } = abort;
  const stop = () => {
    console.error('Stopping. Press Ctrl+C again to stop without finishing what is in progress.');
    abort.abort();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.once('SIGHUP', stop);

  const runOnce = async (config: PipelineConfig): Promise<boolean> => {
    if (dryRun) console.log('Dry run, nothing is written or uploaded.');
    const results = await runPipeline(config, { dryRun, signal, onStep: printStep });
    return results.every((r) => r.failures.length === 0);
  };

  try {
    if (watch) {
      await watchPipeline(path, {
        signal,
        onError: (message) => console.error(`${printable(message)}\nStill using the previous config.`),
        run: async (config) => {
          console.log(`\n[${formatSessionTime(Date.now())}] Running ${path}`);
          await runOnce(config).catch((err: Error) => console.error(`Run failed: ${err.message}`));
          const { schedule } = config.sync ?? {};
          if (!signal.aborted) console.log(`Watching ${path}${schedule ? `, running ${schedule}` : ''}. Ctrl+C stops.`);
        },
      });
    } else {
      const ok = await runOnce(parseConfig(readFileSync(path, 'utf-8'), path));
      if (signal.aborted) process.exitCode = 130;
      else if (!ok) process.exitCode = 1;
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    process.off('SIGHUP', stop);
  }
}

export function registerRun(program: Command): void {
  const DEFAULT = './sessionport.yaml';
  const fail = (err: unknown) => {
    console.error(printable((err as Error).message));
    process.exitCode = 1;
  };

  program
    .command('run')
    .description('Run the exports, imports and sync described in sessionport.yaml')
    .option('-c, --config <file>', 'Config file', DEFAULT)
    .option('-n, --dry-run', 'Show how many sessions each step would write, without writing')
    .option('-w, --watch', 'Keep running: again when the config changes, and on its schedule')
    .action((options: { config: string; dryRun?: boolean; watch?: boolean }) => run(options.config, options).catch(fail));

  program
    .command('validate')
    .description('Check sessionport.yaml and list everything that is wrong with it')
    .option('-c, --config <file>', 'Config file', DEFAULT)
    .action((options: { config: string }) => {
      try {
        const path = configPath(options.config);
        parseConfig(readFileSync(path, 'utf-8'), path);
        console.log(`✅ ${path} is valid.`);
      } catch (err) {
        fail(err);
      }
    });
}
