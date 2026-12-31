import { select, input, confirm } from '@inquirer/prompts';
import { compactSession } from '../render/compact.js';
import { writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, resolve } from 'path';
import { displayTitle, formatSessionTime } from '../ir/normalize.js';
import { printActivation } from './activate.js';
import { extractPlans, selectPlans } from '../ir/plan.js';
import { planSession, renderPlanMarkdown } from '../render/plan.js';
import { fileId, getImporter, getReader, getRenderer, importerNames, rendererNames, sourceNames } from '../tools.js';
import { writeOutput } from '../render/output.js';
import { rememberImport, type ImportSource } from './run.js';

const TOOL_LABELS: Record<string, string> = {
  claude: 'Claude Code',
  opencode: 'OpenCode',
  codex: 'Codex',
  cursor: 'Cursor',
};
const toolLabel = (name: string): string => TOOL_LABELS[name] ?? name;

const SEEDS = ['opencode', 'claude', 'codex', 'generic'];

function rendererLabel(target: string): string {
  if (target === 'json') return '📄 Portable JSON (.session.json)';
  if (target === 'markdown') return '📄 Readable markdown (.md)';
  if (target === 'generic') return '🌱 Seed prompt (generic)';
  if (SEEDS.includes(target)) return `🌱 Seed prompt for ${toolLabel(target)}`;
  return `📄 ${target} (.${getRenderer(target).extension})`;
}

export async function runWizard(): Promise<void> {
  const sourceVal = await select<string>({
    message: 'Select source tool:',
    loop: false,
    choices: sourceNames().map((value) => ({ name: toolLabel(value), value })),
  });

  const reader = getReader(sourceVal);

  const sessions = reader.listSessions();
  if (sessions.length === 0) {
    console.log(`No sessions found for ${sourceVal}.`);
    return;
  }

  // The reader flags plans while listing, so the choice can be offered before
  // picking a session rather than after. Readers that cannot tell leave the
  // flag undefined, and the question is asked after the read instead.
  const planCount = sessions.filter((s) => s.hasPlan).length;
  const want = planCount
    ? await select<'session' | 'plan'>({
        message: 'What do you want to port?',
        loop: false,
        choices: [
          { name: 'A whole session', value: 'session' },
          {
            name: `Just a plan  (${planCount} of ${sessions.length} sessions have one)`,
            value: 'plan',
          },
        ],
      })
    : undefined;

  const pool = want === 'plan' ? sessions.filter((s) => s.hasPlan) : sessions;

  const sessionChoice = await select<string>({
    message:
      want === 'plan'
        ? `Select a session to take the plan from (${pool.length} available):`
        : `Select session (${pool.length} available, use arrows to browse):`,
    loop: false,
    choices: pool.map((s) => ({
      name:
        `${displayTitle(s, 65).padEnd(67)} ${formatSessionTime(s.updatedAt || s.createdAt)}` +
        `${s.model ? ' [' + s.model + ']' : ''}` +
        // Redundant once the list is already filtered down to plans.
        `${s.hasPlan && want !== 'plan' ? '  \u{1F4CB} plan' : ''}`,
      value: s.id,
    })),
    pageSize: 10,
  });

  console.log(`Reading session...`);
  const sourceSession = reader.readSession(sessionChoice);
  const source: ImportSource = { tool: sourceVal, id: sessionChoice, session: sourceSession };
  const plans = extractPlans(sourceSession);

  let what: 'session' | 'plan' = want ?? 'session';

  if (want === undefined && plans.length) {
    // No listing-level detection for this source, so ask now that we know.
    what = await select<'session' | 'plan'>({
      message: 'What do you want to port?',
      loop: false,
      choices: [
        { name: 'The whole session', value: 'session' },
        {
          name: `Just the plan${plans.length > 1 ? ` (${plans.length} revisions)` : ''}`,
          value: 'plan',
        },
      ],
    });
  }

  if (what === 'plan') {
    if (!plans.length) {
      console.log('That session turned out not to carry a readable plan.');
      return;
    }
    await doPlan(source, plans);
    return;
  }

  const mode = await select<'as-is' | 'compacted'>({
    message: 'Export mode:',
    loop: false,
    choices: [
      { name: 'As-is (full conversation history)', value: 'as-is' },
      { name: 'Compacted (summarized tool calls/outputs, trimmed reasoning)', value: 'compacted' },
    ],
  });

  const target = await select<string>({
    message: 'Target:',
    loop: false,
    choices: [
      ...importerNames().map((name) => ({ name: `📥 Import into ${toolLabel(name)}`, value: `import:${name}` })),
      { name: '───── Export to file ─────', value: '-sep-' },
      ...rendererNames().map((value) => ({ name: rendererLabel(value), value })),
    ],
  });

  if (target === '-sep-') {
    console.log('Please select a valid target.');
    return;
  }

  const finalSession = mode === 'compacted' ? compactSession(sourceSession) : sourceSession;

  if (target.startsWith('import:')) {
    await doImport(finalSession, target.slice('import:'.length), source, mode);
  } else {
    await doExport(finalSession, target, mode);
  }
}

async function doPlan(
  source: ImportSource,
  found: import('../ir/plan.js').PlanIR[],
): Promise<void> {
  const { session } = source;
  const all =
    found.length > 1 &&
    (await confirm({
      message: `Include all ${found.length} plan revisions? (No = only the final one)`,
      default: false,
    }));

  const plans = selectPlans(found, all);
  const planIR = planSession(session, plans);

  const target = await select<string>({
    message: 'Send the plan to:',
    loop: false,
    choices: [
      // OpenCode first: it is where plans usually go.
      ...['opencode', ...importerNames().filter((n) => n !== 'opencode')].map((value) => ({
        name: `📥 ${toolLabel(value)}`,
        value,
      })),
      { name: '📄 Markdown file', value: 'markdown' },
    ],
  });

  if (target === 'markdown') {
    const outDir = await input({ message: 'Output directory:', default: './export' });
    const resolvedDir = resolve(outDir);
    if (!existsSync(resolvedDir)) mkdirSync(resolvedDir, { recursive: true });
    const outPath = join(resolvedDir, `${fileId(session).replace(/[^a-z0-9_-]/gi, '_')}_plan.md`);
    writeFileSync(outPath, renderPlanMarkdown(session, plans), 'utf-8');
    console.log(`\n✅ Plan written: ${outPath}`);
    return;
  }

  await doImport(planIR, target, source, 'plan');
}

async function doImport(
  session: import('../ir/types.js').SessionIR,
  target: string,
  source: ImportSource,
  mode: string,
): Promise<void> {
  try {
    const result = getImporter(target).importSession(session);
    console.log(`\n✅ Session imported into ${toolLabel(target)}!`);
    console.log(`   Title: "${session.title}"`);
    console.log(`   Messages: ${result.messageCount}`);
    if (result.path && target !== 'opencode' && target !== 'codex') console.log(`   File: ${result.path}`);
    printActivation(target, result);
    rememberImport(source, mode, result);
    if (target === 'opencode') console.log(`   (DB backup saved at: opencode.db.sessionport-backup)`);
  } catch (err) {
    console.error(`\n❌ Import failed: ${(err as Error).message}`);
  }
}

async function doExport(
  session: import('../ir/types.js').SessionIR,
  target: string,
  mode: string,
): Promise<void> {
  const outDir = await input({
    message: 'Output directory:',
    default: './export',
  });

  const baseName = `${session.sourceTool}_${fileId(session)}_${mode}`;
  const outPath = writeOutput(session, getRenderer(target), baseName, outDir, mode === 'compacted');

  if (target === 'json') console.log(`\n📄 JSON session exported:\n   ${outPath}`);
  else if (target === 'markdown') console.log(`\n📄 Markdown transcript exported:\n   ${outPath}`);
  else if (SEEDS.includes(target)) console.log(`\n🌱 Seed prompt for ${target} exported:\n   ${outPath}`);
  else console.log(`\n📄 ${target} exported:\n   ${outPath}`);
}
