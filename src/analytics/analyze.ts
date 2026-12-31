import { resolve } from 'path';
import type { MessageIR } from '../ir/types.js';
import { callFiles } from '../ir/files.js';
import { formatSessionTime, isSystemCommand, stripXml } from '../ir/normalize.js';
import { readClaudeSubagents } from '../readers/claude.js';
import type { LoadedSession } from '../tools.js';
import { DEFAULT_PRICING, type Pricing } from './pricing.js';
import { addUsage, emptyUsage, messageModel, messageUsage, type Usage } from './usage.js';

export interface UsageRow extends Usage {
  name: string;
  sessions: number;
  messages: number;
}

export interface SessionRow extends Usage {
  tool: string;
  id: string;
  title: string;
  messages: number;
}

export interface CountRow {
  name: string;
  count: number;
}

export interface Analytics {
  /** Start of the period in epoch milliseconds; null for all time. */
  since: number | null;
  /** `messages` counts prompts and replies with text, not tool calls or their results. */
  totals: Usage & { sessions: number; messages: number };
  byDay: UsageRow[];
  bySession: SessionRow[];
  byTool: UsageRow[];
  byModel: UsageRow[];
  /** Calls per tool. This list and the two below hold the top 100. */
  topTools: CountRow[];
  /** Edits per file. */
  topFiles: CountRow[];
  /** Sessions whose prompts use the word. */
  topTopics: CountRow[];
  unpricedModels: string[];
}

const TOP = 100;
/** Longer prompts are pasted logs, and matching unclosed tags in them takes quadratic time. */
const MAX_PROMPT = 50_000;

const STOPWORDS = new Set(
  `about above after again all also and any are aren't because been before being below between both but can can't
  cannot could couldn't did didn't does doesn't doing don't done down during each few for from further get got had has
  have having her here hers him his how i'm into isn't it's its just let let's like make many may me more most much must
  need needs new nor not now off once one only other our ours out over own per please same see she should shouldn't so
  some still such sure take than that that's the their theirs them then there there's these they this those through too
  two under until use used using very want was wasn't way we'll we're were what what's when where which while who whom
  why will with won't would wouldn't yes yet you you're your yours i'll i've okay thanks thank`.split(/\s+/),
);

/** The distinct words of a prompt that could name a topic: no code blocks, injected context, paths or stopwords. */
export function promptWords(text: string): Set<string> {
  if (isSystemCommand(text)) return new Set();
  const prose = stripXml(
    text.slice(0, MAX_PROMPT).replace(/<(system-reminder|pasted_content)\b[\s\S]*?<\/\1>/g, ' ').replace(/```[\s\S]*?(```|$)/g, ' '),
  ).toLowerCase();
  const words = prose
    .split(/\s+/)
    .filter((chunk) => !/[/\\_=]|\w\.\w/.test(chunk))
    .flatMap((chunk) => chunk.replace(/’/g, "'").match(/\p{L}[\p{L}\p{N}'-]*[\p{L}\p{N}]/gu) ?? []);
  return new Set(words.filter((word) => word.length > 2 && word.length <= 30 && !STOPWORDS.has(word)));
}

function hasText(message: MessageIR): boolean {
  return (
    (message.role === 'user' || message.role === 'assistant') &&
    message.parts.some((part) => part.kind === 'text' && part.text.trim() !== '')
  );
}

function bump(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function ranked(counts: Map<string, number>): CountRow[] {
  return [...counts]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, TOP);
}

/** Builds the figures from sessions read one at a time; `since` keeps messages from that moment on. */
export function analyze(
  loaded: Iterable<LoadedSession>,
  { since, pricing = DEFAULT_PRICING }: { since?: number; pricing?: Pricing } = {},
): Analytics {
  const totals = { ...emptyUsage(), sessions: 0, messages: 0 };
  const groups = {
    day: new Map<string, UsageRow>(),
    tool: new Map<string, UsageRow>(),
    model: new Map<string, UsageRow>(),
  };
  const bySession: SessionRow[] = [];
  const tools = new Map<string, number>();
  const files = new Map<string, number>();
  const topics = new Map<string, number>();
  const owners = new Map<string, string>();

  for (const { tool, summary, session } of loaded) {
    const row: SessionRow = { tool, id: summary.id, title: session.title, messages: 0, ...emptyUsage() };
    const joined = new Set<UsageRow>();
    const words = new Set<string>();
    let active = false;

    const group = (kind: keyof typeof groups, name: string): UsageRow => {
      let entry = groups[kind].get(name);
      if (!entry) {
        entry = { name, sessions: 0, messages: 0, ...emptyUsage() };
        groups[kind].set(name, entry);
      }
      if (!joined.has(entry)) entry.sessions++;
      joined.add(entry);
      return entry;
    };

    const visit = (message: MessageIR, isSubagent: boolean): void => {
      if (since !== undefined && !(message.timestamp >= since)) return;
      active = true;
      const toolRow = group('tool', tool);
      // A resumed or forked session starts with a copy of the messages before it.
      const key = `${tool}:${message.id}`;
      const owner = owners.get(key);
      if (owner !== undefined && owner !== summary.id) return;
      owners.set(key, summary.id);

      const targets = [totals, row, group('day', formatSessionTime(message.timestamp).split(' ')[0]), toolRow];
      const model = messageModel(message, session);
      const usage = messageUsage(message, model, pricing);
      if (usage.tokens.total > 0) {
        for (const target of [...targets, group('model', model)]) addUsage(target, usage);
      }
      if (!isSubagent && hasText(message)) {
        for (const target of targets) target.messages++;
        if (message.role === 'assistant') group('model', model).messages++;
      }

      for (const part of message.parts) {
        if (part.kind === 'tool_call') {
          bump(tools, part.name);
          for (const file of callFiles(part).modified) bump(files, session.cwd ? resolve(session.cwd, file) : file);
        } else if (part.kind === 'text' && message.role === 'user' && !isSubagent) {
          for (const word of promptWords(part.text)) words.add(word);
        }
      }
    };

    for (const message of session.messages) visit(message, false);
    if (tool === 'claude' && session.sourcePath) {
      for (const subagent of readClaudeSubagents(session.sourcePath)) {
        for (const message of subagent.messages) visit(message, true);
      }
    }

    if (!active) continue;
    totals.sessions++;
    bySession.push(row);
    for (const word of words) bump(topics, word);
  }

  const byTokens = (a: Usage, b: Usage): number => b.tokens.total - a.tokens.total;
  const byModel = [...groups.model.values()].sort(byTokens);
  return {
    since: since ?? null,
    totals,
    byDay: [...groups.day.values()].sort((a, b) => a.name.localeCompare(b.name)),
    bySession: bySession.sort(byTokens),
    byTool: [...groups.tool.values()].sort(byTokens),
    byModel,
    topTools: ranked(tools),
    topFiles: ranked(files),
    topTopics: ranked(topics),
    unpricedModels: byModel.filter((m) => m.unpricedTokens > 0).map((m) => m.name),
  };
}
