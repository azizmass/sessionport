import { Command } from 'commander';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { join, resolve, dirname } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';
import { ClaudeReader } from '../readers/claude.js';
import { CodexReader } from '../readers/codex.js';
import { fileId, getImporter, getReader, getRenderer, importerNames, rendererNames, sourceNames } from '../tools.js';
import type { Renderer } from '../plugins/types.js';
import { compactSession } from '../render/compact.js';
import { renderMarkdown } from '../render/markdown.js';
import type { SessionIR } from '../ir/types.js';
import type { ImportResult } from '../importers/types.js';
import { displayTitle, formatSessionTime } from '../ir/normalize.js';
import { extractPlans, selectPlans } from '../ir/plan.js';
import { planSession, renderPlanMarkdown } from '../render/plan.js';
import { printActivation } from './activate.js';
import { registerDiff } from './diff.js';
import { registerPlugins } from './plugins.js';
import { registerGraph } from './graph.js';
import { registerAnalytics } from './analytics.js';
import { getTags, sessionKey, sessionsWithTag } from '../tags/store.js';
import { registerTags } from './tags.js';
import { registerSync } from './sync.js';

// dist/ mirrors src/, so package.json sits two levels up either way.
function packageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return JSON.parse(readFileSync(join(here, '..', '..', 'package.json'), 'utf-8')).version;
  } catch {
    return '0.0.0';
  }
}

function listSessions(source: string, tag?: string): void {
  const reader = getReader(source);
  const tagged = tag === undefined ? undefined : sessionsWithTag(tag);
  const sessions = reader
    .listSessions()
    .filter((s) => !tagged || tagged.has(sessionKey(source, s.id)));
  if (sessions.length === 0) {
    console.log(`No sessions found for ${source}${tag === undefined ? '' : ` with tag ${tag}`}.`);
    return;
  }
  console.log(`\n${source.toUpperCase()} sessions:`);
  console.log('-'.repeat(80));
  for (const s of sessions) {
    const updated = formatSessionTime(s.updatedAt || s.createdAt);
    const model = s.model ? ` [${s.model}]` : '';
    const label = displayTitle(s, 50);
    console.log(
      `  ${s.id.padEnd(44)} ${updated}  ${label.padEnd(52)}${model}`,
    );
  }
  console.log();
}

/** Render a session into `outputDir` and return the path written. */
export function writeOutput(
  session: SessionIR,
  renderer: Renderer,
  baseName: string,
  outputDir: string,
  compacted = false,
): string {
  const { target, extension } = renderer;
  const content: unknown = renderer.render(session, { compacted });
  if (typeof content !== 'string') throw new Error(`Renderer "${target}" did not return text`);

  const resolvedDir = resolve(outputDir);
  mkdirSync(resolvedDir, { recursive: true });
  const safeName = baseName.replace(/[^a-z0-9_-]/g, '_');
  const suffix = target === 'json' || target === 'markdown' ? '' : `_to_${target}`;
  const outPath = join(resolvedDir, `${safeName}${suffix}.${extension}`);
  writeFileSync(outPath, content, 'utf-8');
  return outPath;
}

function exportSession(
  source: string,
  id: string,
  target: string,
  mode: 'as-is' | 'compacted',
  outputDir: string,
  quiet: boolean,
): void {
  const reader = getReader(source);
  const renderer = getRenderer(target);
  let session: SessionIR;
  try {
    session = reader.readSession(id);
  } catch (err) {
    console.error(`Error reading session: ${(err as Error).message}`);
    process.exit(1);
  }

  const finalSession = mode === 'compacted' ? compactSession(session) : session;
  const baseName = `${session.sourceTool}_${fileId(session)}_${mode}`;
  const outPath = writeOutput(finalSession, renderer, baseName, outputDir);
  if (!quiet) console.log(`Written: ${outPath}`);
}

function convertFile(
  filePath: string,
  from: string,
  to: string,
  mode: 'as-is' | 'compacted',
  outputDir: string,
  quiet: boolean,
): void {
  const renderer = getRenderer(to);
  const resolvedFile = resolve(filePath);
  if (!existsSync(resolvedFile)) {
    console.error(`File not found: ${resolvedFile}`);
    process.exit(1);
  }

  let session: SessionIR;

  if (from === 'claude') {
    const reader = new ClaudeReader();
    session = reader.readFromFile(resolvedFile);
  } else if (from === 'codex') {
    const reader = new CodexReader();
    session = reader.readFromFile(resolvedFile);
  } else {
    console.error(`Convert --from must be claude or codex (got: ${from})`);
    process.exit(1);
  }

  const finalSession = mode === 'compacted' ? compactSession(session) : session;
  const baseName = `convert_${from}_${mode}`;
  const outPath = writeOutput(finalSession, renderer, baseName, outputDir);
  if (!quiet) console.log(`Written: ${outPath}`);
}

function exportAll(
  source: string,
  target: string,
  mode: 'as-is' | 'compacted',
  outputDir: string,
  quiet: boolean,
): void {
  const reader = getReader(source);
  const renderer = getRenderer(target);
  const sessions = reader.listSessions();
  if (sessions.length === 0) {
    console.log(`No sessions found for ${source}.`);
    return;
  }
  for (const s of sessions) {
    try {
      const session = reader.readSession(s.id);
      const finalSession = mode === 'compacted' ? compactSession(session) : session;
      const baseName = `${session.sourceTool}_${fileId(session)}_${mode}`;
      writeOutput(finalSession, renderer, baseName, outputDir);
    } catch (err) {
      console.error(`Failed to export ${s.id}: ${(err as Error).message}`);
    }
  }
  if (!quiet) console.log(`Exported ${sessions.length} sessions to ${resolve(outputDir)}.`);
}

function importSession(
  source: string,
  id: string,
  mode: 'as-is' | 'compacted',
  targetTool: string,
): void {
  const reader = getReader(source);
  let session: SessionIR;
  try {
    session = reader.readSession(id);
  } catch (err) {
    console.error(`Error reading session: ${(err as Error).message}`);
    process.exit(1);
  }

  const finalSession = mode === 'compacted' ? compactSession(session) : session;
  let result: ImportResult;

  try {
    result = getImporter(targetTool).importSession(finalSession);
    console.log(`✅ Imported "${session.title}" → ${targetTool}`);
    console.log(`   Messages: ${result.messageCount}`);
    printActivation(targetTool, result);
  } catch (err) {
    console.error(`❌ Import failed: ${(err as Error).message}`);
    process.exit(1);
  }
}

function exportPlan(
  source: string,
  id: string,
  target: string,
  all: boolean,
  outputDir: string,
  quiet: boolean,
): void {
  const reader = getReader(source);
  let session: SessionIR;
  try {
    session = reader.readSession(id);
  } catch (err) {
    console.error(`Error reading session: ${(err as Error).message}`);
    process.exit(1);
  }

  const found = extractPlans(session);
  if (found.length === 0) {
    console.error(
      `No plan found in ${source} session ${id}. Only sessions where plan mode was used carry one.`,
    );
    process.exit(1);
  }

  const plans = selectPlans(found, all);
  const planIR = planSession(session, plans);

  if (target === 'markdown') {
    const resolvedDir = resolve(outputDir);
    if (!existsSync(resolvedDir)) mkdirSync(resolvedDir, { recursive: true });
    const safeName = `${session.sourceTool}_${fileId(session)}_plan`.replace(/[^a-z0-9_-]/gi, '_');
    const outPath = join(resolvedDir, `${safeName}.md`);
    writeFileSync(outPath, renderPlanMarkdown(session, plans), 'utf-8');
    if (!quiet) console.log(`Written: ${outPath}`);
    return;
  }

  if (target === 'stdout') {
    console.log(renderPlanMarkdown(session, plans));
    return;
  }

  let result: ImportResult;
  try {
    result = getImporter(target).importSession(planIR);
  } catch (err) {
    console.error(`❌ Plan export failed: ${(err as Error).message}`);
    process.exit(1);
  }

  if (quiet) return;
  const revisions = plans.length > 1 ? ` (${plans.length} revisions)` : '';
  console.log(`✅ Exported plan "${planIR.title}"${revisions} → ${target}`);
  printActivation(target, result);
  if (result.path) console.log(`   ${result.path}`);
}

export function createProgram(): Command {
  const program = new Command();

  program
    .name('sessionport')
    .description('Port AI coding sessions between tools (Claude Code ⇄ OpenCode ⇄ Codex)')
    .version(packageVersion());

  program
    .command('list')
    .description('List sessions from a source tool')
    .argument('<source>', `Source tool: ${sourceNames().join(', ')}`)
    .option('--tag <tag>', 'Only sessions with this tag')
    .action((source: string, options: { tag?: string }) => {
      try {
        listSessions(source, options.tag);
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exit(1);
      }
    });

  program
    .command('export')
    .description('Export a session')
    .argument('<source>', `Source tool: ${sourceNames().join(', ')}`)
    .argument('<id>', 'Session ID')
    .option('-t, --to <target>', `Target format: ${rendererNames().join(', ')}`, 'markdown')
    .option('-m, --mode <mode>', 'Export mode: as-is, compacted', 'as-is')
    .option('-o, --out <dir>', 'Output directory', './export')
    .option('-q, --quiet', 'Suppress progress output')
    .action(
      (source: string, id: string, options: { to: string; mode: string; out: string; quiet?: boolean }) => {
        exportSession(source, id, options.to, options.mode as 'as-is' | 'compacted', options.out, options.quiet ?? false);
      },
    );

  program
    .command('export-all')
    .description('Export all sessions from a source tool')
    .argument('<source>', `Source tool: ${sourceNames().join(', ')}`)
    .option('-t, --to <target>', 'Target format', 'markdown')
    .option('-m, --mode <mode>', 'Export mode: as-is, compacted', 'as-is')
    .option('-o, --out <dir>', 'Output directory', './export')
    .option('-q, --quiet', 'Suppress progress output')
    .action(
      (source: string, options: { to: string; mode: string; out: string; quiet?: boolean }) => {
        exportAll(source, options.to, options.mode as 'as-is' | 'compacted', options.out, options.quiet ?? false);
      },
    );

  program
    .command('convert')
    .description('Convert a file directly without scanning source directories')
    .argument('<file>', 'Path to session file (.jsonl)')
    .requiredOption('-f, --from <source>', 'Source format: claude, codex')
    .option('-t, --to <target>', 'Target format', 'markdown')
    .option('-m, --mode <mode>', 'Export mode: as-is, compacted', 'as-is')
    .option('-o, --out <dir>', 'Output directory', './export')
    .option('-q, --quiet', 'Suppress progress output')
    .action(
      (file: string, options: { from: string; to: string; mode: string; out: string; quiet?: boolean }) => {
        convertFile(file, options.from, options.to, options.mode as 'as-is' | 'compacted', options.out, options.quiet ?? false);
      },
    );

  program
    .command('inspect')
    .description('Preview a session as markdown in the terminal')
    .argument('<source>', `Source tool: ${sourceNames().join(', ')}`)
    .argument('<id>', 'Session ID')
    .option('-m, --mode <mode>', 'View mode: as-is, compacted', 'compacted')
    .action(
      (source: string, id: string, options: { mode: string }) => {
        const reader = getReader(source);
        try {
          const session = reader.readSession(id);
          const finalSession = options.mode === 'compacted' ? compactSession(session) : session;
          let tags: string[] = [];
          try {
            tags = getTags(source, id).map((t) => t.tag);
          } catch (err) {
            console.error(`Tags not shown: ${(err as Error).message}`);
          }
          console.log(
            renderMarkdown(finalSession, {
              compacted: options.mode === 'compacted',
              tags,
            }),
          );
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
      },
    );

  program
    .command('import')
    .description('Import a session from one tool into another')
    .argument('<source>', `Source tool: ${sourceNames().join(', ')}`)
    .argument('<id>', 'Session ID')
    .argument('<target>', `Target tool: ${importerNames().join(', ')}`)
    .option('-m, --mode <mode>', 'Import mode: as-is, compacted', 'as-is')
    .action(
      (source: string, id: string, target: string, options: { mode: string }) => {
        importSession(source, id, options.mode as 'as-is' | 'compacted', target);
      },
    );

  program
    .command('plan')
    .description('Export the plan from a session (plan mode) into another tool')
    .argument('<source>', `Source tool: ${sourceNames().join(', ')}`)
    .argument('<id>', 'Session ID')
    .option('-t, --to <target>', 'Target: opencode, claude, codex, markdown, stdout', 'opencode')
    .option('-a, --all', 'Include every plan revision, not just the final one')
    .option('-o, --out <dir>', 'Output directory (markdown only)', './export')
    .option('-q, --quiet', 'Suppress progress output')
    .action(
      (source: string, id: string, options: { to: string; all?: boolean; out: string; quiet?: boolean }) => {
        exportPlan(source, id, options.to, options.all ?? false, options.out, options.quiet ?? false);
      },
    );

  program
    .command('cleanup')
    .description('Remove orphaned sessions from a tool\'s database (sessions with no event history)')
    .argument('<tool>', 'Tool to clean up: opencode')
    .option('-n, --dry-run', 'List orphans without deleting')
    .action((tool: string, options: { dryRun?: boolean }) => {
      if (tool !== 'opencode') {
        console.error(`Unsupported tool: ${tool}. Only 'opencode' is supported.`);
        process.exit(1);
      }
      const dbPath = join(homedir(), '.local', 'share', 'opencode', 'opencode.db');
      if (!existsSync(dbPath)) {
        console.error(`OpenCode database not found at ${dbPath}.`);
        process.exit(1);
      }
      return import('better-sqlite3').then((Database) => {
        const db = new Database.default(dbPath);
        const orphans = db.prepare(
          `SELECT s.id, s.title, s.time_created FROM session s
           WHERE (SELECT COALESCE(MAX(seq), 0) FROM event_sequence es WHERE es.aggregate_id = s.id) = 0
           ORDER BY s.time_created DESC`
        ).all() as { id: string; title: string; time_created: number }[];

        if (orphans.length === 0) {
          console.log('No orphaned sessions found.');
          db.close();
          return;
        }

        console.log(`Found ${orphans.length} orphaned session(s):`);
        for (const o of orphans) {
          const date = new Date(o.time_created).toLocaleString();
          console.log(`  ${o.id.slice(0, 26)}  ${date}  ${o.title}`);
        }

        if (options.dryRun) {
          console.log('\n(Dry run — no deletions performed. Pass --dry-run to list only.)');
          db.close();
          return;
        }

        const ids = orphans.map((o) => o.id);
        const del = db.transaction(() => {
          db.prepare(`DELETE FROM part WHERE session_id IN (${ids.map(() => '?').join(',')})`).run(...ids);
          db.prepare(`DELETE FROM message WHERE session_id IN (${ids.map(() => '?').join(',')})`).run(...ids);
          db.prepare(`DELETE FROM event WHERE aggregate_id IN (${ids.map(() => '?').join(',')})`).run(...ids);
          db.prepare(`DELETE FROM event_sequence WHERE aggregate_id IN (${ids.map(() => '?').join(',')})`).run(...ids);
          db.prepare(`DELETE FROM session WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
        });
        del();
        console.log(`\nDeleted ${orphans.length} orphaned session(s).`);
        db.close();
      }).catch((err) => {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      });
    });

  registerDiff(program);
  registerPlugins(program);
  registerGraph(program);
  registerAnalytics(program);
  registerTags(program);
  registerSync(program);

  return program;
}
