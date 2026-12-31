import { ClaudeReader } from './readers/claude.js';
import { OpenCodeReader } from './readers/opencode.js';
import { CodexReader } from './readers/codex.js';
import type { Reader, SessionSummary } from './readers/types.js';
import { ClaudeImporter } from './importers/claude.js';
import { OpenCodeImporter } from './importers/opencode.js';
import { CodexImporter } from './importers/codex.js';
import type { Importer } from './importers/types.js';
import type { SessionIR } from './ir/types.js';

const readers = new Map<string, () => Reader>([
  ['claude', () => new ClaudeReader()],
  ['opencode', () => new OpenCodeReader()],
  ['codex', () => new CodexReader()],
]);

const importers = new Map<string, () => Importer>([
  ['claude', () => new ClaudeImporter()],
  ['opencode', () => new OpenCodeImporter()],
  ['codex', () => new CodexImporter()],
]);

export function sourceNames(): string[] {
  return [...readers.keys()];
}

export function getReader(source: string): Reader {
  const create = readers.get(source);
  if (!create) throw new Error(`Unknown source: ${source}. Use: ${sourceNames().join(', ')}`);
  return create();
}

export function getImporter(target: string): Importer {
  const create = importers.get(target);
  if (!create) {
    throw new Error(`Unknown import target: ${target}. Use: ${[...importers.keys()].join(', ')}`);
  }
  return create();
}

export interface LoadedSession {
  tool: string;
  summary: SessionSummary;
  session: SessionIR;
}

/**
 * Read sessions one at a time across tools. A tool that is not installed or a
 * session that cannot be read is reported and skipped, not fatal.
 */
export function* readSessions(
  tools: string[] = sourceNames(),
  onError: (message: string) => void = (m) => console.error(m),
): Generator<LoadedSession> {
  for (const tool of tools) {
    const reader = getReader(tool);
    let summaries: SessionSummary[];
    try {
      summaries = reader.listSessions();
    } catch (err) {
      onError(`Skipped ${tool}: ${(err as Error).message}`);
      continue;
    }
    for (const summary of summaries) {
      let session: SessionIR;
      try {
        session = reader.readSession(summary.id);
      } catch (err) {
        onError(`Skipped ${tool} session ${summary.id}: ${(err as Error).message}`);
        continue;
      }
      yield { tool, summary, session };
    }
  }
}
