import type { Command } from 'commander';
import { formatSessionTime } from '../ir/normalize.js';
import { ApiError, modelName, requireApiKey } from '../llm.js';
import type { SessionStamp } from '../readers/types.js';
import { listStamps, searchSessions } from '../search.js';
import { searchWithModel } from '../search-llm.js';
import { autoTags } from '../tags/auto.js';
import { llmTags } from '../tags/llm.js';
import {
  addTags,
  allTags,
  countTags,
  getTags,
  removeTags,
  sessionKey,
  setAutoTags,
  taggedStamps,
  type AutoOrigin,
} from '../tags/store.js';
import { getReader, sourceNames } from '../tools.js';

/** Raise when the rules in tags/auto.ts change, so that unchanged sessions are tagged again. */
const RULES_VERSION = 1;

interface TagOptions {
  remove?: boolean;
  auto?: boolean;
  llm?: boolean;
  model?: string;
  source?: string;
}

interface SearchOptions {
  source?: string;
  tag?: string;
  limit: string;
  llm?: boolean;
  model?: string;
}

/** Session text is untrusted: a control character could rewrite the terminal. */
function plain(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
}

/** Rewrites one stderr line on a terminal, and stays quiet in a pipe. */
function progress(label: string, done: number, total: number): void {
  if (!process.stderr.isTTY) return;
  process.stderr.write(done < total ? `\r${label} ${done}/${total}` : '\r\x1b[K');
}

function reportErrors(run: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(run)
    .catch((err) => {
      console.error(`Error: ${plain((err as Error).message)}`);
      process.exitCode = 1;
    });
}

/** Sessions of one tool. A tool that cannot be read is fatal only when the user named it. */
function stampsOf(source: string, named: boolean): SessionStamp[] {
  try {
    return listStamps(source);
  } catch (err) {
    if (named) throw err;
    console.error(`Skipped ${source}: ${plain((err as Error).message)}`);
    return [];
  }
}

/** The tool a session belongs to. Ids are only unique within one tool. */
function findSource(id: string, source?: string): string {
  if (source) getReader(source);
  const found = (source ? [source] : sourceNames()).filter((s) => stampsOf(s, source !== undefined).some((x) => x.id === id));
  if (found.length === 0) throw new Error(`Session not found: ${id}`);
  if (found.length > 1) throw new Error(`${id} exists in ${found.join(' and ')}. Choose one with --source.`);
  return found[0];
}

async function autoTag(scope: string | undefined, options: TagOptions): Promise<void> {
  const oneId = scope !== undefined && !sourceNames().includes(scope) ? scope : undefined;
  if (scope && !oneId && options.source && options.source !== scope) {
    throw new Error(`Two different sources: ${scope} and ${options.source}.`);
  }
  const named = oneId ? findSource(oneId, options.source) : (scope ?? options.source);
  const sessions = (named ? [named] : sourceNames())
    .flatMap((source) => stampsOf(source, named !== undefined).map((s) => ({ source, ...s })))
    .filter((s) => oneId === undefined || s.id === oneId);

  const model = modelName(options.model);
  const taggers: { origin: AutoOrigin; version: string; seen: Map<string, string> }[] = [
    { origin: 'auto', version: `v${RULES_VERSION}`, seen: taggedStamps('auto') },
  ];
  if (options.llm) taggers.push({ origin: 'llm', version: model, seen: taggedStamps('llm') });

  const work = sessions
    .map((s) => ({
      ...s,
      todo: taggers.filter((t) => t.seen.get(sessionKey(s.source, s.id)) !== `${t.version} ${s.stamp}`),
    }))
    .filter((s) => s.todo.length > 0);

  if (options.llm) {
    requireApiKey();
    const calls = work.filter((s) => s.todo.some((t) => t.origin === 'llm')).length;
    console.error(
      `Sending an excerpt of ${calls} session(s) to the Anthropic API (${model}): the title, the start of your messages (up to 4000 characters) and the names of changed files.`,
    );
  }

  let failed = 0;
  // shortcut: one model call at a time, add a small pool if tagging a whole history is too slow
  for (const [i, s] of work.entries()) {
    progress('Tagging', i, work.length);
    try {
      const session = getReader(s.source).readSession(s.id);
      for (const t of s.todo) {
        const tags = t.origin === 'llm' ? await llmTags(session, model) : autoTags(session);
        setAutoTags(s.source, s.id, tags, t.origin, `${t.version} ${s.stamp}`);
      }
    } catch (err) {
      // An API error would repeat for every session. A bad reply or an unreadable session would not.
      if (err instanceof ApiError) throw err;
      failed++;
      console.error(`Skipped ${s.source} session ${plain(s.id)}: ${plain((err as Error).message)}`);
    }
  }
  progress('Tagging', work.length, work.length);
  console.log(`Tagged ${work.length - failed} session(s), ${sessions.length - work.length} unchanged.`);
  if (oneId && named) printTags(named, oneId);
  if (failed > 0) process.exitCode = 1;
}

function printTags(source: string, id: string): void {
  const tags = getTags(source, id);
  console.log(tags.length > 0 ? tags.map((t) => t.tag).join(', ') : 'No tags.');
}

async function runTag(args: string[], options: TagOptions): Promise<void> {
  if (options.auto) {
    if (options.remove) throw new Error('--auto and --remove cannot be combined.');
    if (args.length > 1) throw new Error('--auto takes at most one source or session id.');
    return autoTag(args[0], options);
  }
  if (options.llm || options.model) throw new Error('--llm and --model need --auto.');
  const [id, ...tags] = args;
  if (!id) throw new Error('Give a session id and one or more tags, or use --auto.');
  const source = findSource(id, options.source);
  if (options.remove) {
    if (tags.length === 0) throw new Error('Give the tags to remove.');
    const removed = removeTags(source, id, tags);
    if (removed.length === 0) throw new Error(`The session has none of these tags: ${tags.join(', ')}`);
  } else if (tags.length > 0) {
    addTags(source, id, tags);
  }
  printTags(source, id);
}

async function runSearch(query: string, options: SearchOptions): Promise<void> {
  const limit = Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`Invalid --limit: ${options.limit}`);
  if (options.source) getReader(options.source);
  if (options.model && !options.llm) throw new Error('--model needs --llm.');
  const filters = {
    sources: options.source ? [options.source] : undefined,
    tag: options.tag,
    limit,
    onError: (message: string) => console.error(plain(message)),
    onProgress: (done: number, total: number) => progress('Indexing', done, total),
  };
  let hits;
  if (options.llm) {
    requireApiKey();
    console.error(
      `Sending your query, then the titles and snippets of up to 20 matching sessions, to the Anthropic API (${modelName(options.model)}).`,
    );
    hits = await searchWithModel(query, filters, options.model);
  } else {
    hits = searchSessions(query, filters);
  }
  if (hits.length === 0) {
    console.log('No matching sessions.');
    return;
  }
  const tags = allTags();
  for (const hit of hits) {
    console.log(`\n${hit.source} ${plain(hit.sessionId)}  ${formatSessionTime(hit.updatedAt)}`);
    console.log(`  ${plain(hit.title)}`);
    if (hit.snippet) console.log(`  ${plain(hit.snippet)}`);
    const own = tags.get(sessionKey(hit.source, hit.sessionId));
    if (own) console.log(`  tags: ${own.join(', ')}`);
  }
}

export function registerTags(program: Command): void {
  program
    .command('tag')
    .description('Add, remove or show the tags of a session, or tag sessions automatically')
    .argument('[args...]', '<id> <tag...>, or with --auto: a source or a session id (default: every session)')
    .option('--remove', 'Remove the given tags')
    .option('--auto', 'Find tags from the session content, on this machine')
    .option('--llm', 'With --auto: also ask a Claude model (sends an excerpt to the Anthropic API)')
    .option('--model <model>', 'Model for --llm (default: SESSIONPORT_MODEL or claude-haiku-5-5)')
    .option('--source <source>', 'Source tool, when the id exists in more than one')
    .action((args: string[], options: TagOptions) => reportErrors(() => runTag(args, options)));

  program
    .command('tags')
    .description('List tags with the number of sessions that have them')
    .option('--source <source>', 'Only sessions of this tool')
    .action((options: { source?: string }) =>
      reportErrors(() => {
        if (options.source) getReader(options.source);
        const counts = countTags(options.source);
        if (counts.length === 0) console.log('No tags yet. Try: sessionport tag --auto');
        for (const { tag, count } of counts) console.log(`${String(count).padStart(6)}  ${tag}`);
      }),
    );

  program
    .command('search')
    .description('Search sessions of every tool by meaning-related words')
    .argument('<query>', 'What to look for; "quoted words" match as a phrase')
    .option('--source <source>', 'Only sessions of this tool')
    .option('--tag <tag>', 'Only sessions with this tag')
    .option('--limit <n>', 'Number of results', '10')
    .option('--llm', 'Let a Claude model widen the query and rank the results (sends text to the Anthropic API)')
    .option('--model <model>', 'Model for --llm (default: SESSIONPORT_MODEL or claude-haiku-5-5)')
    .action((query: string, options: SearchOptions) => reportErrors(() => runSearch(query, options)));
}
