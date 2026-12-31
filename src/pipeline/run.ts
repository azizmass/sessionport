import { existsSync } from 'fs';
import type { SessionIR } from '../ir/types.js';
import type { SessionSummary } from '../readers/types.js';
import { compactSession } from '../render/compact.js';
import { outputPath, writeOutput } from '../render/output.js';
import { push, status } from '../sync/index.js';
import { fileId, getImporter, getReader, getRenderer } from '../tools.js';
import type { ExportStep, ImportStep, PipelineConfig } from './config.js';
import { contentHash, RunState } from './state.js';

export interface StepResult {
  step: string;
  /** What happened to how many sessions, e.g. `imported`, `unchanged`. */
  counts: Record<string, number>;
  /** Worth telling, but not a failure. */
  notes: string[];
  failures: string[];
}

export interface RunOptions {
  /** Count what would be done; write and upload nothing. */
  dryRun?: boolean;
  /** Stops before the next session or step. */
  signal?: AbortSignal;
  onStep?: (result: StepResult) => void;
}

/** Runs every step in the order of the file, the sync last. One that fails does not stop the others. */
export async function runPipeline(config: PipelineConfig, options: RunOptions = {}): Promise<StepResult[]> {
  const { signal, dryRun = false } = options;
  const results: StepResult[] = [];
  const state = new RunState(dryRun);

  const run = async (step: string, work: (result: StepResult) => Promise<void>): Promise<void> => {
    if (signal?.aborted) return;
    const result: StepResult = { step, counts: {}, notes: [], failures: [] };
    try {
      await work(result);
    } catch (err) {
      result.failures.push((err as Error).message);
    }
    results.push(result);
    options.onStep?.(result);
  };

  /** Hands over each session, and counts what `work` says became of it. */
  const each = async (
    tool: string,
    since: (() => number) | undefined,
    result: StepResult,
    work: (session: SessionIR, id: string) => string,
    skip?: (summary: SessionSummary) => string | undefined,
  ): Promise<void> => {
    const reader = getReader(tool);
    const from = since?.() ?? -Infinity;
    // A tool's index can name a session twice, or without a date: that one is kept.
    const summaries = new Map(reader.listSessions().filter((s) => !(s.updatedAt < from)).map((s) => [s.id, s]));
    const count = (outcome: string) => (result.counts[outcome] = (result.counts[outcome] ?? 0) + 1);
    for (const summary of summaries.values()) {
      // Reading is synchronous: without a pause Ctrl+C would only be noticed at the end.
      await new Promise(setImmediate);
      if (signal?.aborted) return;
      try {
        count(skip?.(summary) ?? work(reader.readSession(summary.id), summary.id));
      } catch (err) {
        result.failures.push(`${summary.id}: ${(err as Error).message}`);
      }
    }
  };

  const exportStep = (tool: string, { to, dir, mode, since }: ExportStep) =>
    run(`${tool} → ${to} in ${dir}`, async (result) => {
      const renderer = getRenderer(to);
      await each(tool, since, result, (session, id) => {
        const baseName = `${tool}_${fileId({ ...session, id }, true)}_${mode}`;
        const path = outputPath(renderer, baseName, dir);
        const hash = contentHash(session);
        if (state.exportedHash(path) === hash && existsSync(path)) return 'unchanged';
        if (dryRun) return 'to write';
        const compacted = mode === 'compacted';
        writeOutput(compacted ? compactSession(session) : session, renderer, baseName, dir, compacted);
        state.recordExport(path, hash);
        return 'written';
      });
    });

  const importStep = (target: string, { from: source, mode, since }: ImportStep) =>
    run(`${source} → ${target}`, async (result) => {
      const importer = getImporter(target);
      const skipCopy = (id: string) => (state.isCopy(source, id) ? 'imported by sessionport, skipped' : undefined);
      const work = (session: SessionIR, id: string): string => {
        if (session.messages.length === 0) return 'empty';
        const key = { source, id, target, mode };
        const hash = contentHash(session);
        const before = state.importedHashes(key);
        if (before.includes(hash)) return 'unchanged';
        if (before.length > 0) {
          result.notes.push(`${id} has changed since it was imported. Import it again with: sessionport import ${source} ${id} ${target} --mode ${mode}`);
          return 'changed, left alone';
        }
        if (dryRun) return 'to import';
        const { sessionId } = importer.importSession(mode === 'compacted' ? compactSession(session) : session);
        state.recordImport(key, hash, sessionId);
        return 'imported';
      };
      await each(
        source,
        since,
        result,
        (session, id) => (dryRun ? work(session, id) : state.exclusive(() => skipCopy(id) ?? work(session, id))),
        ({ id }) => skipCopy(id),
      );
    });

  try {
    for (const { tool, ...steps } of config.sources) {
      for (const step of steps.export) await exportStep(tool, step);
      for (const step of steps.import) await importStep(tool, step);
    }
    const target = config.sync?.push;
    if (target) {
      await run(`push to ${target.endpoint}`, async (result) => {
        const syncOptions = { ...target, onMessage: (m: string) => void result.notes.push(m) };
        if (dryRun) {
          const { synced, toPush, conflicts, failed } = await status(syncOptions);
          result.counts = { 'to upload': toPush.length, unchanged: synced, conflicts: conflicts.length };
          result.failures = failed.map((f) => `${f.session}: ${f.reason}`);
          return;
        }
        const { uploaded, unchanged, behind, conflicts, failed } = await push(syncOptions);
        result.counts = { uploaded: uploaded.length, unchanged, 'newer on the remote': behind.length, conflicts: conflicts.length };
        if (behind.length + conflicts.length > 0) result.notes.push('See: sessionport sync status --endpoint ' + target.endpoint);
        result.failures = failed.map((f) => `${f.session}: ${f.reason}`);
      });
    }
  } finally {
    state.close();
  }
  return results;
}
