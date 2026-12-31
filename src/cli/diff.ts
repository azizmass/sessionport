import type { Command } from 'commander';
import { mkdirSync, writeFileSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { getReader, sourceNames } from '../tools.js';
import { compactSession } from '../render/compact.js';
import type { SessionIR } from '../ir/types.js';
import { diffSessions } from '../diff/engine.js';
import { diffBlocks } from '../diff/blocks.js';
import { renderDiffHtml } from '../diff/html.js';
import { renderDiffTerminal } from '../diff/terminal.js';

interface Resolved {
  name: string;
  session: SessionIR;
}

// rollout-2026-07-25T10-13-02-<id>.jsonl, or with milliseconds: ...-02-663Z-<id>.jsonl
const CODEX_FILE = /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d(?:-\d{3}Z)?-/;

function readExact(tool: string, id: string): Resolved {
  const session = getReader(tool).readSession(id);
  // The Codex reader accepts any part of a rollout's file name; comparing a
  // session that merely looks like the one asked for would be misleading.
  if (tool === 'codex' && basename(session.sourcePath ?? '').replace(CODEX_FILE, '') !== `${id}.jsonl`) {
    throw new Error(`Codex session not found: ${id} (use the full id)`);
  }
  return { name: `${tool}:${id}`, session };
}

/** Find a session by `<tool>:<id>`, or by id alone in every tool or just `source`. */
export function resolveSession(ref: string, source?: string): Resolved {
  const colon = ref.indexOf(':');
  const tool = colon > 0 ? ref.slice(0, colon) : source;
  const id = ref.slice(colon + 1);
  if (!id) throw new Error('Session id is empty.');
  if (tool) return readExact(tool, id);

  const found: Resolved[] = [];
  const reasons: string[] = [];
  for (const name of sourceNames()) {
    try {
      found.push(readExact(name, id));
    } catch (err) {
      reasons.push(`  ${name}: ${(err as Error).message}`);
    }
  }
  if (found.length === 0) throw new Error(`Session not found in any tool: ${id}\n${reasons.join('\n')}`);
  if (found.length > 1) {
    throw new Error(`Session id is ambiguous: ${id}. Use one of: ${found.map((f) => f.name).join(', ')}`);
  }
  return found[0];
}

interface DiffOptions {
  source?: string;
  format: string;
  out?: string;
  summary?: boolean;
  compacted?: boolean;
}

function runDiff(refA: string, refB: string | undefined, options: DiffOptions): void {
  if (options.format !== 'terminal' && options.format !== 'html') {
    throw new Error(`Unknown format: ${options.format}. Use: terminal, html`);
  }
  if (options.compacted && refB) throw new Error('--compacted compares one session with itself; give a single session.');
  if (!options.compacted && !refB) throw new Error('Give a second session, or --compacted.');

  const a = resolveSession(refA, options.source);
  const b = refB
    ? resolveSession(refB, options.source)
    : { name: `${a.name} (compacted)`, session: compactSession(a.session) };

  const diff = diffSessions(a.session, b.session, { a: a.name, b: b.name });
  const blocks = options.summary ? undefined : diffBlocks(diff);

  const safe = (name: string): string => name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 60);
  const out = options.out ?? (options.format === 'html' ? join('export', `diff_${safe(a.name)}_${safe(b.name)}.html`) : undefined);
  const color = !out && Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  const text = options.format === 'html' ? renderDiffHtml(diff, blocks) : renderDiffTerminal(diff, blocks, color);

  if (!out) {
    // Closing the pager early is not an error.
    process.stdout.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE') throw err;
      process.exit(0);
    });
    process.stdout.write(text);
    return;
  }
  const path = resolve(out);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf-8');
  console.log(`Written: ${path}`);
}

export function registerDiff(program: Command): void {
  program
    .command('diff')
    .description('Compare two sessions, or a session with its compacted form')
    .argument('<session-a>', 'Session as <tool>:<id>, or an id to look up in every tool')
    .argument('[session-b]', 'Session to compare it with')
    .option('-s, --source <tool>', 'Tool to look bare ids up in: claude, opencode, codex')
    .option('-f, --format <format>', 'Output format: terminal, html', 'terminal')
    .option('-o, --out <file>', 'Write to this file (default for html: ./export/diff_<a>_<b>.html)')
    .option('--summary', 'Only totals, tool calls, files and tokens')
    .option('--compacted', 'Compare the session with its own compacted form')
    .action((a: string, b: string | undefined, options: DiffOptions) => {
      try {
        runDiff(a, b, options);
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exit(1);
      }
    });
}
