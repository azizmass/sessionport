import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import Database from 'better-sqlite3';
import { analyze, promptWords } from '../src/analytics/analyze.js';
import { DEFAULT_PRICING, findPrice, loadPricing } from '../src/analytics/pricing.js';
import { renderAnalyticsCsv, renderAnalyticsText } from '../src/analytics/render.js';
import { estimateCost, sessionUsage } from '../src/analytics/usage.js';
import { parsePeriod } from '../src/cli/analytics.js';
import { createProgram } from '../src/cli/commands.js';
import type { MessageIR, SessionIR } from '../src/ir/types.js';
import { ClaudeImporter } from '../src/importers/claude.js';
import { ClaudeReader } from '../src/readers/claude.js';
import { CodexReader } from '../src/readers/codex.js';
import { OpenCodeReader } from '../src/readers/opencode.js';
import type { LoadedSession } from '../src/tools.js';
import { createOpenCodeV2Fixture } from './fixtures/gen-fixtures.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sp-analytics-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function writeJsonl(path: string, events: unknown[]): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, events.map((e) => JSON.stringify(e)).join('\n'));
  return path;
}

const claudeLine = (id: string, uuid: string, content: unknown, usage: object, timestamp = '2026-12-01T10:00:00Z') => ({
  type: 'assistant',
  uuid,
  sessionId: 's1',
  timestamp,
  message: { role: 'assistant', id, model: 'claude-opus-5-6', content: [content], usage },
});

describe('token usage per reader', () => {
  it('counts a Claude response split over several lines once, with its cache and thinking tokens', () => {
    const usage = {
      input_tokens: 2,
      output_tokens: 970,
      output_tokens_details: { thinking_tokens: 111 },
      cache_read_input_tokens: 62643,
      cache_creation_input_tokens: 4135,
      cache_creation: { ephemeral_1h_input_tokens: 4135, ephemeral_5m_input_tokens: 0 },
    };
    const file = writeJsonl(join(dir, 'p', 's1.jsonl'), [
      claudeLine('m1', 'a', { type: 'thinking', thinking: 'hm' }, { ...usage, output_tokens: 1, output_tokens_details: null }),
      claudeLine('m1', 'b', { type: 'text', text: 'hi' }, usage),
      claudeLine('m2', 'c', { type: 'text', text: 'bye' }, { input_tokens: 1, output_tokens: 2 }),
    ]);
    const session = new ClaudeReader(dir).readFromFile(file);
    expect(session.messages.map((m) => m.tokens !== undefined)).toEqual([false, true, true]);
    expect(session.messages[1].tokens).toMatchObject({ output: 859, reasoning: 111, cacheWrite1h: 4135 });
    expect(sessionUsage(session).tokens).toEqual({
      input: 3, output: 861, reasoning: 111, cacheRead: 62643, cacheWrite: 4135, total: 67753,
    });
  });

  it('reads Codex token events, ignores repeats and splits the overlapping counts', () => {
    const at = { timestamp: '2026-12-01T10:00:00Z' };
    const count = (total: number, last: object) => ({
      ...at, type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total }, last_token_usage: last } },
    });
    const first = { input_tokens: 100, cached_input_tokens: 60, output_tokens: 30, reasoning_output_tokens: 10, total_tokens: 130 };
    const file = writeJsonl(join(dir, 'rollout.jsonl'), [
      { ...at, type: 'session_meta', payload: { session_id: 'c1', model_provider: 'openai' } },
      { ...at, type: 'turn_context', payload: { model: 'gpt-5.6-terra' } },
      { ...at, type: 'event_msg', payload: { type: 'token_count', info: null } },
      count(7, { input_tokens: 7 }),
      { ...at, type: 'response_item', payload: { type: 'function_call', call_id: 'x', name: 'shell', arguments: '{"command":["ls"]}' } },
      count(130, first),
      count(130, first),
      { ...at, type: 'response_item', payload: { type: 'function_call_output', call_id: 'x', output: 'ok' } },
      { ...at, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } },
      count(180, { input_tokens: 45, output_tokens: 5 }),
    ]);
    const session = new CodexReader(dir).readFromFile(file);
    const usage = sessionUsage(session);
    expect(usage.tokens).toEqual({ input: 92, output: 25, reasoning: 10, cacheRead: 60, cacheWrite: 0, total: 187 });
    expect(Object.keys(usage.byModel)).toEqual(['gpt-5.6-terra']);
    expect(session.model).toEqual({ provider: 'openai', id: 'gpt-5.6-terra' });
    expect(session.messages[0].parts[0]).toMatchObject({ kind: 'tool_call', name: 'shell' });
  });

  it('reads OpenCode content kept in session_part and keeps usage of a message without content', () => {
    const file = join(dir, 'opencode.db');
    createOpenCodeV2Fixture(file);
    const db = new Database(file);
    db.exec('CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, data TEXT)');
    const message = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)');
    const data = {
      content: [], model: { id: 'glm-5.3', providerID: 'opencode-go' },
      tokens: { input: 5, output: 7, reasoning: 3, cache: { read: 11, write: 0 } },
    };
    message.run('msg_parts', 'ses_v2fixture', 'assistant', 90, 1, 1, JSON.stringify(data));
    message.run('msg_empty', 'ses_v2fixture', 'assistant', 91, 1, 1, JSON.stringify(data));
    message.run('msg_compact', 'ses_v2fixture', 'compaction', 92, 1, 1, JSON.stringify({ summary: 's', tokens: { input: 9 } }));
    const part = db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?)');
    part.run('msg_parts', 'ses_v2fixture', 1, JSON.stringify({
      type: 'tool', id: 'call_9', name: 'shell',
      state: { status: 'completed', input: { command: 'ls' }, content: [{ type: 'text', text: 'a.ts' }] },
    }));
    part.run('msg_parts', 'ses_v2fixture', 0, JSON.stringify({ type: 'text', text: 'Looking' }));
    db.close();

    const { messages } = new OpenCodeReader(file).readSession('ses_v2fixture');
    expect(messages.find((m) => m.id === 'msg_parts')!.parts.map((p) => p.kind)).toEqual(['text', 'tool_call', 'tool_result']);
    expect(messages.find((m) => m.id === 'msg_empty')!.tokens).toMatchObject({ output: 7, reasoning: 3, cacheRead: 11 });
    expect(messages.find((m) => m.id === 'msg_compact')!.tokens).toMatchObject({ input: 9 });
  });

  it('finds the model of a legacy OpenCode assistant message', () => {
    const file = join(dir, 'legacy.db');
    const db = new Database(file);
    db.exec(`
      CREATE TABLE session (id TEXT, title TEXT, slug TEXT, directory TEXT, model TEXT, agent TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      INSERT INTO session VALUES ('s', 't', 't', '/p', NULL, NULL, 1, 1);
    `);
    db.prepare("INSERT INTO message VALUES ('m', 's', 1, ?)").run(
      JSON.stringify({ role: 'assistant', modelID: 'glm-5.2', providerID: 'opencode-go', tokens: { input: 1 } }),
    );
    db.close();
    const session = new OpenCodeReader(file).readSession('s');
    expect(session.messages[0].model).toMatchObject({ provider: 'opencode-go', id: 'glm-5.2' });
  });
});

it('keeps reasoning and cache tokens when a session is imported into Claude', () => {
  const before = process.env.HOME;
  process.env.HOME = dir;
  try {
    const tokens = { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 };
    const { session } = load('a', [assistant('1', { tokens })]);
    const { path } = new ClaudeImporter().importSession(session);
    const usage = sessionUsage(new ClaudeReader().readFromFile(path!)).tokens;
    expect(usage).toEqual({ input: 1, output: 5, reasoning: 0, cacheRead: 4, cacheWrite: 5, total: 15 });
  } finally {
    process.env.HOME = before;
  }
});

describe('estimateCost', () => {
  const M = 1_000_000;
  it('prices each kind of token, one-hour cache writes included', () => {
    const tokens = { input: M, output: M, reasoning: M, cacheRead: M, cacheWrite: 2 * M, cacheWrite1h: M };
    expect(estimateCost(tokens, 'claude-opus-5-6')).toBeCloseTo(4 + 20 + 20 + 0.2 + 5 + 8);
  });

  it('uses the long-prompt rate per request and the rate of the day', () => {
    expect(estimateCost({ input: 100_000 }, 'claude-haiku-5-5')).toBeCloseTo(0.01);
    expect(estimateCost({ input: 50_000, cacheRead: 50_001 }, 'claude-haiku-5-5')).toBeCloseTo(0.0275);
    const before = Date.parse('2026-12-31T23:59:59Z');
    expect(estimateCost({ input: M }, 'gemini-3.8-flash', DEFAULT_PRICING, before)).toBeCloseTo(0.75);
    expect(estimateCost({ input: M }, 'gemini-3.8-flash', DEFAULT_PRICING, before + 1000)).toBeCloseTo(1.5);
  });

  it('knows aliases, and has no price for an unknown model', () => {
    for (const id of ['claude-haiku-4-5-20251001', 'anthropic/claude-haiku-4-5', 'claude-haiku-4-5[1m]']) {
      expect(findPrice(id, DEFAULT_PRICING)).toBe(DEFAULT_PRICING['claude-haiku-4-5']);
    }
    for (const id of ['nope', 'toString', '__proto__']) expect(estimateCost({ input: 1 }, id)).toBeUndefined();
  });

  it('merges a pricing file over the defaults and rejects a bad one', () => {
    const file = join(dir, 'pricing.json');
    writeFileSync(file, '{"nope":{"input":1,"output":2}}');
    const pricing = loadPricing(file);
    expect(estimateCost({ input: M }, 'nope', pricing)).toBe(1);
    expect(pricing['claude-opus-5']).toBe(DEFAULT_PRICING['claude-opus-5']);
    writeFileSync(file, '{"nope":{"input":"1","output":2}}');
    expect(() => loadPricing(file)).toThrow('nope.input');
    expect(() => loadPricing(join(dir, 'missing.json'))).toThrow('Cannot read pricing file');
  });
});

const NOON = new Date(2026, 11, 20, 12).getTime();
const DAY = 86_400_000;

function assistant(id: string, over: Partial<MessageIR> = {}): MessageIR {
  return {
    id, role: 'assistant', timestamp: NOON, model: { provider: 'x', id: 'claude-opus-5-6' },
    tokens: { input: 1_000_000 }, parts: [{ kind: 'text', text: 'ok' }], ...over,
  };
}

function load(id: string, messages: MessageIR[], title = id): LoadedSession {
  const session: SessionIR = { id, sourceTool: 'opencode', title, cwd: '/repo', createdAt: 0, updatedAt: 0, messages };
  return { tool: 'opencode', summary: { id, title, tool: 'opencode', createdAt: 0, updatedAt: 0, path: '' }, session };
}

describe('analyze', () => {
  it('filters by message time and leaves out sessions without a message in the period', () => {
    const a = analyze(
      [load('a', [assistant('1', { timestamp: NOON - 3 * DAY }), assistant('2')]), load('b', [assistant('3', { timestamp: NOON - 3 * DAY })])],
      { since: NOON - DAY },
    );
    expect(a.totals).toMatchObject({ sessions: 1, messages: 1, cost: 4 });
    expect(a.byDay.map((d) => d.name)).toEqual(['2026-12-20']);
    expect(a.bySession.map((s) => s.id)).toEqual(['a']);
  });

  it('counts messages a forked session copied only once', () => {
    const a = analyze([load('fork', [assistant('1'), assistant('2')]), load('original', [assistant('1')])]);
    expect(a.totals).toMatchObject({ sessions: 2, messages: 2, tokens: { total: 2_000_000 } });
    expect(a.byTool[0].sessions).toBe(2);
  });

  it('never presents unpriced usage as free', () => {
    const unknown = assistant('1', { model: { provider: 'x', id: 'mystery' } });
    const only = analyze([load('a', [unknown])]);
    expect(only.totals).toMatchObject({ cost: null, unpricedTokens: 1_000_000 });
    expect(renderAnalyticsText(only)).toMatch(/Cost +unknown/);
    const mixed = analyze([load('a', [unknown, assistant('2')])]);
    expect(mixed.totals).toMatchObject({ cost: 4, unpricedTokens: 1_000_000 });
    expect(mixed.unpricedModels).toEqual(['mystery']);
    expect(renderAnalyticsText(mixed)).toMatch(/\$4\.00\+[\s\S]*No price for: mystery/);
  });

  it('ranks tools, edited files and prompt topics', () => {
    const edit = (path: string) => ({ kind: 'tool_call' as const, id: 'c', name: 'edit', input: { filePath: path } });
    const prompt = (id: string, text: string): MessageIR => ({ id, role: 'user', timestamp: NOON, parts: [{ kind: 'text', text }] });
    const a = analyze([
      load('a', [prompt('1', 'Fix the billing billing adapter'), assistant('2', { parts: [edit('src/a.ts'), edit('/repo/src/a.ts'), edit('b.ts')] })]),
      load('b', [prompt('3', 'billing again')]),
    ]);
    expect(a.topTools).toEqual([{ name: 'edit', count: 3 }]);
    expect(a.topFiles[0]).toEqual({ name: '/repo/src/a.ts', count: 2 });
    expect(a.topTopics[0]).toEqual({ name: 'billing', count: 2 });
  });

  it('adds Claude subagent files to the session that started them, but not to its messages', () => {
    const usage = { input_tokens: 10, output_tokens: 0 };
    writeJsonl(join(dir, 'p', 's1.jsonl'), [claudeLine('m1', 'a', { type: 'text', text: 'hi' }, usage)]);
    writeJsonl(join(dir, 'p', 's1', 'subagents', 'wf', 'agent-1.jsonl'), [
      claudeLine('m2', 'b', { type: 'tool_use', id: 't', name: 'Bash', input: {} }, usage),
      claudeLine('m3', 'c', { type: 'text', text: 'done' }, usage),
    ]);
    writeFileSync(join(dir, 'p', 's1', 'subagents', 'agent-0.jsonl'), 'null\n');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reader = new ClaudeReader(dir);
    const [summary] = reader.listSessions();
    const a = analyze([{ tool: 'claude', summary, session: reader.readSession('s1') }]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
    expect(a.totals).toMatchObject({ sessions: 1, messages: 1, tokens: { input: 30 } });
    expect(a.topTools).toEqual([{ name: 'Bash', count: 1 }]);
  });
});

it('promptWords drops code, injected context, paths and stopwords', () => {
  const text = 'Please refactor the Café-Parser in src/a.ts <system-reminder>secret</system-reminder> ```\nconst x\n``` don’t!';
  expect([...promptWords(text)]).toEqual(['refactor', 'café-parser']);
  expect(promptWords('/clear now').size).toBe(0);
  const start = Date.now();
  promptWords('x ' + '<'.repeat(300_000));
  promptWords('x ' + '<system-reminder '.repeat(20_000));
  expect(Date.now() - start).toBeLessThan(2000);
});

describe('output', () => {
  it('quotes CSV cells and defuses formulas', () => {
    const csv = renderAnalyticsCsv(analyze([
      load('a', [assistant('1')], '\x1b=HYPERLINK("http://x","a,b")'),
      load('b', [assistant('2')], ' @SUM(1)'),
      load('c', [assistant('3')], 'plain\n"title"'),
    ]));
    expect(csv).toContain(`"'=HYPERLINK(""http://x"",""a,b"")"`);
    expect(csv).toContain(`"' @SUM(1)"`);
    expect(csv).toContain('"plain\n""title"""');
    const lines = csv.split('\r\n').filter((l) => l.startsWith('"total"') || l.startsWith('section'));
    expect(lines[1].split(',').length).toBe(lines[0].split(',').length);
  });

  it('strips terminal control sequences', () => {
    expect(renderAnalyticsText(analyze([load('a', [assistant('1')], '\x1b[2Jevil\u202e')]))).not.toMatch(/[\x1b\u202e]/);
  });

  it('parses periods', () => {
    expect(parsePeriod('7d')).toBe(7 * DAY);
    expect(parsePeriod('24h')).toBe(DAY);
    for (const bad of ['7', '0d', '-1d', '7m', 'd']) expect(() => parsePeriod(bad)).toThrow('Invalid period');
  });
});

it('runs from the command line and honours pricing.json', async () => {
  const project = join(dir, '.claude', 'projects', 'p');
  mkdirSync(project, { recursive: true });
  copyFileSync(join(import.meta.dirname, 'fixtures', 'claude-test.jsonl'), join(project, 'claude-test.jsonl'));
  mkdirSync(join(dir, '.config', 'sessionport'), { recursive: true });
  writeFileSync(join(dir, '.config', 'sessionport', 'pricing.json'), '{"claude-opus-5":{"input":0,"output":0}}');
  const before = process.env.HOME;
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  process.env.HOME = dir;
  try {
    const out = join(dir, 'a.json');
    await createProgram().parseAsync(['node', 'sp', 'analytics', '--source', 'claude', '--format', 'json', '--out', out]);
    const result = JSON.parse(readFileSync(out, 'utf-8'));
    expect(result.totals).toMatchObject({ sessions: 1, cost: 0, unpricedTokens: 0 });
    expect(result.totals.tokens.total).toBeGreaterThan(0);
  } finally {
    process.env.HOME = before;
    log.mockRestore();
  }
});
