import type { MessageIR, SessionIR, TokenUsage, ToolCallPart, ToolResultPart } from '../ir/types.js';
import { sessionUsage } from '../analytics/usage.js';
import { touchedFiles } from '../ir/files.js';
import { toolInput, translateToolCall } from '../importers/tools.js';
import { clean } from './blocks.js';
import { lcs } from './lcs.js';
import type {
  DiffCounts,
  DiffEntry,
  DiffMetric,
  EntryDiff,
  EntryKind,
  FileChanges,
  SessionDiff,
} from './types.js';

const OUTPUT_MARK = '\n── output ──\n';

// What the importers write where a call had no output; the same as having none.
const NO_OUTPUT = new Set(['', '(no output)', 'No tool output captured (imported session).']);

function callBody(call: ToolCallPart): { label: string; body: string } {
  const { name, input } = translateToolCall(call.name, toolInput(call.input), 'claude');
  const fields = Object.entries(input as Record<string, unknown>);
  // Bare text input (Codex scripts, compacted calls) is wrapped as { input } on import.
  if (fields.length === 1 && fields[0][0] === 'input' && typeof fields[0][1] === 'string') {
    return { label: name, body: fields[0][1] };
  }
  const lines = fields
    .sort(([x], [y]) => (x < y ? -1 : 1))
    .map(([key, value]) => {
      const text = typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '');
      return text.includes('\n') ? `${key}:\n${text}` : `${key}: ${text}`;
    });
  return { label: name, body: lines.join('\n') };
}

function resultBody(result: ToolResultPart): string {
  const content = result.content.trim();
  if (NO_OUTPUT.has(content)) return result.isError && !content ? `${OUTPUT_MARK}(error)` : '';
  return `${OUTPUT_MARK}${result.isError ? '(error)\n' : ''}${content}`;
}

/** Flatten a session into the steps that are compared. */
export function sessionEntries(session: SessionIR): DiffEntry[] {
  const entries: DiffEntry[] = [];
  const openCalls = new Map<string, DiffEntry>();

  const add = (kind: EntryKind, label: string, body: string, callId?: string): void => {
    if (body.trim() || kind === 'tool') entries.push({ kind, label, body, callId });
  };

  for (const message of session.messages) {
    for (const part of message.parts) {
      switch (part.kind) {
        case 'text':
          add('message', message.role, part.text);
          break;
        case 'reasoning':
          add('reasoning', message.role, part.text);
          break;
        case 'tool_call': {
          const { label, body } = callBody(part);
          add('tool', label, body, part.id);
          openCalls.set(part.id, entries[entries.length - 1]);
          break;
        }
        case 'tool_result': {
          const call = openCalls.get(part.toolCallId);
          if (call) {
            call.body += resultBody(part);
            openCalls.delete(part.toolCallId);
          } else {
            add('tool', '(output without a call)', resultBody(part).trim(), part.toolCallId);
          }
          break;
        }
        case 'file':
          add('file', part.path, part.content ? `${part.path}\n${part.content}` : part.path);
          break;
        case 'agent':
          add('agent', part.name, part.prompt ? `${part.name}\n${part.prompt}` : part.name);
          break;
        case 'meta':
          break;
      }
    }
  }

  for (const entry of entries) entry.body = clean(entry.body).trim();
  return entries;
}

/** Steps further apart than this are not tried as an edited version of each other. */
const PAIR_WINDOW = 64;
const SIMILAR = 0.5;
const COMPARE_CHARS = 2000;

function words(entry: DiffEntry): Set<string> {
  const text = entry.body.split(OUTPUT_MARK, 1)[0].slice(0, COMPARE_CHARS);
  // In a call, argument names say nothing and a path counts as one word, or every
  // two reads in one directory would look alike.
  return new Set(
    entry.kind === 'tool'
      ? text.replace(/^\w+: ?/gm, '').match(/[^\s"'`,;:=(){}[\]]+/g)
      : text.toLowerCase().match(/[\p{L}\p{N}_]+/gu),
  );
}

/** From 0 to 1. */
function similarity(a: DiffEntry, b: DiffEntry, wordsA: Set<string>, wordsB: Set<string>): number {
  if (a.kind !== b.kind || a.label !== b.label) return 0;
  if (a.body.length >= 100 && b.body.length >= 100 && a.body.startsWith(b.body.slice(0, 100))) return 1;
  let common = 0;
  let sharedPath = false;
  for (const word of wordsA) {
    if (!wordsB.has(word)) continue;
    common++;
    if (word.includes('/')) sharedPath = true;
  }
  if (common === 0) return 0;
  const dice = (2 * common) / (wordsA.size + wordsB.size);
  // Compaction shortens a call's input, so its smaller side may decide, unless all
  // they share is one ordinary word.
  if (a.kind !== 'tool' || (common === 1 && !sharedPath)) return dice;
  const overlap = common / Math.min(wordsA.size, wordsB.size);
  // Averaged so that the closest of several candidates wins, not the longest.
  return overlap < SIMILAR ? 0 : Math.max(SIMILAR, (overlap + dice) / 2);
}

function pairSimilar(a: DiffEntry[], b: DiffEntry[]): [number, number][] {
  if (a.length === 0 || b.length === 0) return [];
  const pairs: [number, number][] = [];
  const wordsA = a.map(words);
  const wordsB = b.map(words);
  let next = 0;
  for (let i = 0; i < a.length; i++) {
    const from = Math.max(next, Math.floor((i * b.length) / a.length) - PAIR_WINDOW / 2);
    let best = -1;
    let bestScore = 0;
    for (let j = from; j < Math.min(b.length, from + PAIR_WINDOW); j++) {
      const score = similarity(a[i], b[j], wordsA[i], wordsB[j]);
      if (score >= SIMILAR && score > bestScore) {
        best = j;
        bestScore = score;
      }
    }
    if (best >= 0) {
      pairs.push([i, best]);
      next = best + 1;
    }
  }
  return pairs;
}

type Matcher = (a: DiffEntry[], b: DiffEntry[]) => [number, number][];

const byKey =
  (key: (entry: DiffEntry) => string | undefined): Matcher =>
  (a, b) =>
    lcs(a.map(key), b.map(key));

// Strongest evidence first; each matcher only sees what the ones before left unmatched.
const MATCHERS: Matcher[] = [
  byKey((e) => `${e.kind}\0${e.label}\0${e.body}`),
  byKey((e) => (e.callId ? `${e.label}\0${e.callId}` : undefined)),
  pairSimilar,
];

function align(a: DiffEntry[], b: DiffEntry[], level = 0): EntryDiff[] {
  if (level === MATCHERS.length || a.length === 0 || b.length === 0) {
    return [
      ...a.map((entry): EntryDiff => ({ op: 'removed', a: entry })),
      ...b.map((entry): EntryDiff => ({ op: 'added', b: entry })),
    ];
  }
  const out: EntryDiff[] = [];
  let i = 0;
  let j = 0;
  for (const [x, y] of [...MATCHERS[level](a, b), [a.length, b.length]]) {
    for (const entry of align(a.slice(i, x), b.slice(j, y), level + 1)) out.push(entry);
    if (x < a.length) out.push({ op: a[x].body === b[y].body ? 'same' : 'changed', a: a[x], b: b[y] });
    i = x + 1;
    j = y + 1;
  }
  return out;
}

function compareFiles(a: SessionIR, b: SessionIR): SessionDiff['files'] {
  // Relative to each session's own directory, so two checkouts of one project compare equal.
  const relative = (session: SessionIR, files: string[]): Set<string> => {
    const root = session.cwd ? session.cwd.replace(/\/+$/, '') + '/' : undefined;
    return new Set(files.map((f) => (root && f.startsWith(root) ? f.slice(root.length) : f)));
  };
  const filesA = touchedFiles(a);
  const filesB = touchedFiles(b);
  const compare = (kind: 'read' | 'modified'): FileChanges => {
    const inA = relative(a, filesA[kind]);
    const inB = relative(b, filesB[kind]);
    return {
      onlyA: [...inA].filter((f) => !inB.has(f)).sort(),
      onlyB: [...inB].filter((f) => !inA.has(f)).sort(),
      both: [...inA].filter((f) => inB.has(f)).sort(),
    };
  };
  return { read: compare('read'), modified: compare('modified') };
}

function sumTokens(messages: MessageIR[], field: keyof TokenUsage): number | undefined {
  let sum: number | undefined;
  for (const { tokens } of messages) {
    if (tokens?.[field] !== undefined) sum = (sum ?? 0) + tokens[field];
  }
  return sum;
}

function compareMetrics(a: SessionIR, b: SessionIR, entriesA: DiffEntry[], entriesB: DiffEntry[]): DiffMetric[] {
  const metric = (label: string, of: (s: SessionIR, entries: DiffEntry[]) => number | undefined): DiffMetric => ({
    label,
    a: of(a, entriesA),
    b: of(b, entriesB),
  });
  const metrics = [
    metric('Input tokens', (s) => sumTokens(s.messages, 'input')),
    metric('Output tokens', (s) => sumTokens(s.messages, 'output')),
    metric('Reasoning tokens', (s) => sumTokens(s.messages, 'reasoning')),
    metric('Cache read tokens', (s) => sumTokens(s.messages, 'cacheRead')),
    metric('Cache write tokens', (s) => sumTokens(s.messages, 'cacheWrite')),
    metric('Estimated cost (USD)', (s) => {
      // A partly priced total would look like a cheaper session, so it counts as unknown.
      const { cost, tokens, unpricedTokens } = sessionUsage(s);
      return cost === null || tokens.total === 0 || unpricedTokens > 0 ? undefined : cost;
    }),
    // An older session can lack usage, and a compacted copy keeps the original's, so this is the
    // only row that says how much context the transcript itself would take.
    metric('Transcript size (≈ tokens, chars/4)', (_, entries) =>
      Math.round(entries.reduce((sum, e) => sum + e.body.length, 0) / 4),
    ),
  ];
  return metrics.filter((m) => m.a !== undefined || m.b !== undefined);
}

function compareToolCalls(a: DiffEntry[], b: DiffEntry[]): DiffMetric[] {
  const rows = new Map<string, { label: string; a: number; b: number }>();
  const count = (entries: DiffEntry[], side: 'a' | 'b'): void => {
    for (const { kind, label } of entries) {
      if (kind !== 'tool') continue;
      const row = rows.get(label) ?? { label, a: 0, b: 0 };
      row[side]++;
      rows.set(label, row);
    }
  };
  count(a, 'a');
  count(b, 'b');
  return [...rows.values()].filter((r) => r.a !== r.b).sort((x, y) => Math.abs(y.a - y.b) - Math.abs(x.a - x.b));
}

/** Compare two sessions, which may come from different tools. */
export function diffSessions(a: SessionIR, b: SessionIR, names: { a?: string; b?: string } = {}): SessionDiff {
  const entriesA = sessionEntries(a);
  const entriesB = sessionEntries(b);
  const entries = align(entriesA, entriesB);

  const zero = (): DiffCounts => ({ same: 0, changed: 0, added: 0, removed: 0 });
  const counts = { message: zero(), reasoning: zero(), tool: zero(), file: zero(), agent: zero() };
  for (const entry of entries) counts[(entry.a ?? entry.b)!.kind][entry.op]++;

  const side = (session: SessionIR, name?: string) => ({
    name: name ?? `${session.sourceTool}:${session.id}`,
    title: session.title,
    cwd: session.cwd,
  });
  return {
    a: side(a, names.a),
    b: side(b, names.b),
    entries,
    counts,
    toolCalls: compareToolCalls(entriesA, entriesB),
    files: compareFiles(a, b),
    metrics: compareMetrics(a, b, entriesA, entriesB),
  };
}
