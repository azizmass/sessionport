import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { z } from 'zod';
import { createProgram } from '../src/cli/commands.js';
import type { SessionIR } from '../src/ir/types.js';
import { ApiError, askModel } from '../src/llm.js';
import { searchWithModel } from '../src/search-llm.js';
import { tagExcerpt } from '../src/tags/llm.js';
import {
  addTags,
  allTags,
  countTags,
  getTags,
  normalizeTag,
  removeTags,
  sessionKey,
  sessionsWithTag,
  setAutoTags,
} from '../src/tags/store.js';

const FIXTURES = 'test/fixtures/claude-projects';
const ID = 'claude-test';
const ENV = ['HOME', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'SESSIONPORT_MODEL'];
const names = (source: string, id: string) => getTags(source, id).map((t) => t.tag);

let home: string;
let before: Record<string, string | undefined>;

beforeEach(() => {
  before = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  home = mkdtempSync(join(tmpdir(), 'sp-tags-'));
  process.env.HOME = home;
  for (const k of ENV.slice(1)) delete process.env[k];
});

afterEach(() => {
  for (const k of ENV) {
    if (before[k] === undefined) delete process.env[k];
    else process.env[k] = before[k];
  }
  process.exitCode = undefined;
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('tag store', () => {
  it('normalises tags and rejects what cannot be one', () => {
    expect(normalizeTag('  Bug Fix ')).toBe('bug-fix');
    expect(normalizeTag('C++')).toBe('c++');
    expect(normalizeTag('\x1b[31mred')).toBeUndefined();
    expect(normalizeTag('')).toBeUndefined();
    expect(() => addTags('claude', 'a', ['ok', '--bad'])).toThrow('Invalid tag');
    expect(names('claude', 'a')).toEqual([]);
  });

  it('keeps manual tags and removed tags when auto-tagging runs again', () => {
    addTags('claude', 'a', ['mine', 'python']);
    setAutoTags('claude', 'a', ['python', 'react', 'debugging'], 'auto', '1');
    expect(removeTags('claude', 'a', ['react', 'absent'])).toEqual(['react']);
    setAutoTags('claude', 'a', ['react', 'vue'], 'auto', '2');
    expect(getTags('claude', 'a')).toEqual([
      { tag: 'mine', origin: 'manual' },
      { tag: 'python', origin: 'manual' },
      { tag: 'vue', origin: 'auto' },
    ]);
    addTags('claude', 'a', ['react']);
    expect(names('claude', 'a')).toContain('react');
  });

  it('keeps model tags when only the local tagger runs again', () => {
    setAutoTags('claude', 'a', ['payments'], 'llm', '1');
    setAutoTags('claude', 'a', ['vue'], 'auto', '1');
    setAutoTags('claude', 'a', [], 'auto', '2');
    expect(names('claude', 'a')).toEqual(['payments']);
  });

  it('keeps a tag that both taggers gave when one drops it', () => {
    setAutoTags('claude', 'a', ['react'], 'llm', '1');
    setAutoTags('claude', 'a', ['react'], 'auto', '1');
    expect(countTags()).toEqual([{ tag: 'react', count: 1 }]);
    setAutoTags('claude', 'a', ['ui'], 'llm', '2');
    expect(names('claude', 'a')).toEqual(['react', 'ui']);
    expect(removeTags('claude', 'a', ['react'])).toEqual(['react']);
    setAutoTags('claude', 'a', ['react'], 'auto', '2');
    expect(names('claude', 'a')).toEqual(['ui']);
  });

  it('counts tags and finds sessions, per tool', () => {
    addTags('claude', 'a', ['x', 'y']);
    addTags('codex', 'a', ['x']);
    expect(countTags()).toEqual([{ tag: 'x', count: 2 }, { tag: 'y', count: 1 }]);
    expect(countTags('codex')).toEqual([{ tag: 'x', count: 1 }]);
    expect(sessionsWithTag('Y')).toEqual(new Set([sessionKey('claude', 'a')]));
    expect(allTags().get(sessionKey('claude', 'a'))).toEqual(['x', 'y']);
  });

  it('creates no file when reading, and a private one when writing', () => {
    expect(countTags()).toEqual([]);
    expect(readdirSync(home)).toEqual([]);
    addTags('claude', 'a', ['x']);
    expect(statSync(join(home, '.config/sessionport/tags.db')).mode & 0o777).toBe(0o600);
  });
});

async function cli(...args: string[]): Promise<{ out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((m = '') => void out.push(String(m)));
  vi.spyOn(console, 'error').mockImplementation((m = '') => void err.push(String(m)));
  await createProgram().parseAsync(['node', 'sessionport', ...args]);
  return { out: out.join('\n'), err: err.join('\n') };
}

function installClaude(): void {
  mkdirSync(join(home, '.claude'), { recursive: true });
  cpSync(FIXTURES, join(home, '.claude/projects'), { recursive: true });
}

describe('tag, tags, list and inspect commands', () => {
  beforeEach(installClaude);

  it('tags a session by id, filters the list and shows the tags in inspect', async () => {
    expect((await cli('tag', ID, 'Billing', 'api')).out).toBe('api, billing');
    expect((await cli('tags')).out).toMatch(/1 {2}api\n +1 {2}billing/);
    const listed = (await cli('list', 'claude', '--tag', 'billing')).out;
    expect(listed).toContain(ID);
    expect(listed).not.toContain('claude-noisy');
    expect((await cli('inspect', 'claude', ID)).out).toContain('**Tags:** api, billing');
    expect((await cli('tag', ID, 'api', '--remove')).out).toBe('billing');
  });

  it('reports unknown sessions and missing arguments', async () => {
    expect((await cli('tag', 'nope', 'x')).err).toContain('Session not found: nope');
    expect(process.exitCode).toBe(1);
    expect((await cli('tag')).err).toContain('Give a session id');
    expect((await cli('tag', '--auto', '--llm')).err).toContain('ANTHROPIC_API_KEY');
  });

  it('tags every session once, and again only when it changed', async () => {
    const total = readdirSync(join(FIXTURES, 'test-project')).length;
    expect((await cli('tag', '--auto', 'claude')).out).toBe(`Tagged ${total} session(s), 0 unchanged.`);
    expect((await cli('tag', '--auto')).out).toBe(`Tagged 0 session(s), ${total} unchanged.`);
    appendFileSync(join(home, '.claude/projects/test-project', `${ID}.jsonl`), '\n');
    expect((await cli('tag', '--auto')).out).toBe(`Tagged 1 session(s), ${total - 1} unchanged.`);
    expect((await cli('tag', '--auto', 'claude', '--source', 'codex')).err).toContain('Two different sources');
  });

  it('goes on without a tool that cannot be read, and without a damaged tag file', async () => {
    const opencode = join(home, '.local/share/opencode');
    mkdirSync(opencode, { recursive: true });
    writeFileSync(join(opencode, 'opencode.db'), 'not a database'.repeat(100));
    const { out, err } = await cli('tag', ID, 'x');
    expect(out).toBe('x');
    expect(err).toContain('Skipped opencode');
    expect((await cli('tag', '--auto', 'opencode')).err).toContain('Error:');

    writeFileSync(join(home, '.config/sessionport/tags.db'), 'not a database'.repeat(100));
    const inspected = await cli('inspect', 'claude', ID);
    expect(inspected.out).toContain('**Session:**');
    expect(inspected.err).toContain('Tags not shown');
  });

  it('prints search results without control characters', async () => {
    const event = { type: 'user', message: { role: 'user', content: 'zebra \x1b]0;owned\x07 \x1b[2J crossing' } };
    writeFileSync(join(home, '.claude/projects/test-project/evil.jsonl'), JSON.stringify(event));
    const { out } = await cli('search', 'zebra');
    expect(out).toContain('claude evil');
    expect(out).not.toMatch(/[\x00-\x09\x0b-\x1f]/);
  });
});

describe('--llm', () => {
  let server: Server;
  let requests: { headers: Record<string, unknown>; body: any }[];
  let replies: { status?: number; body: unknown }[];
  const answer = (value: unknown) => ({
    body: {
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking', thinking: '' },
        { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) },
      ],
    },
  });

  beforeEach(async () => {
    installClaude();
    requests = [];
    replies = [];
    server = createServer((req, res) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        requests.push({ headers: req.headers, body: JSON.parse(data) });
        const reply = replies.shift() ?? { status: 400, body: { error: { message: 'no reply queued' } } };
        res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', 'retry-after': '0.01' });
        res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    process.env.ANTHROPIC_API_KEY = 'test-key';
  });
  afterEach(() => new Promise((done) => server.close(done)));

  it('stores cleaned tags, says what it sends, and does not pay twice', async () => {
    replies.push({ status: 529, body: {} }, answer({ tags: ['Rate Limits', '\x1b[2J', 'rate-limits', 'x'.repeat(99)] }));
    const { out, err } = await cli('tag', '--auto', '--llm', '--model', 'some-model', ID);
    expect(out).toContain('rate-limits');
    expect(getTags('claude', ID).filter((t) => t.origin === 'llm')).toEqual([{ tag: 'rate-limits', origin: 'llm' }]);
    expect(err).toContain('Sending an excerpt of 1 session(s)');
    expect(requests).toHaveLength(2);
    expect(requests[1].headers).toMatchObject({ 'x-api-key': 'test-key', 'anthropic-version': '2026-10-21' });
    expect(requests[1].body).toMatchObject({ model: 'some-model', output_config: { format: { type: 'json_schema' } } });
    await cli('tag', '--auto', '--llm', '--model', 'some-model', ID);
    expect(requests).toHaveLength(2);
  });

  it('skips a session with an unusable reply and stops on an API error', async () => {
    replies.push(answer('not json'));
    expect((await cli('tag', '--auto', '--llm', ID)).err).toContain('did not answer with JSON');
    replies.push({ body: { stop_reason: 'refusal', content: [] } });
    expect((await cli('tag', '--auto', '--llm', ID)).err).toContain('refusal');
    replies.push({ status: 401, body: { error: { message: 'bad key' } } });
    requests = [];
    expect((await cli('tag', '--auto', '--llm')).err).toContain('Anthropic API error 401: bad key');
    expect(requests).toHaveLength(1);
    expect(getTags('claude', ID).some((t) => t.origin === 'llm')).toBe(false);
  });

  it('sends valid text and stops when the connection breaks', async () => {
    replies.push(answer({ ok: true }));
    await askModel({ system: 's', prompt: 'half \ud83d', schema: {}, reply: z.object({}) });
    expect(requests[0].body.messages[0].content).toBe('half \ufffd');
    server.close();
    server.closeAllConnections();
    await expect(askModel({ system: 's', prompt: 'p', schema: {}, reply: z.object({}) })).rejects.toThrow(ApiError);
  });

  it('sends a bounded excerpt of user text only', () => {
    const session = {
      title: 'T',
      messages: [
        { role: 'assistant', parts: [{ kind: 'text', text: 'ASSISTANT' }] },
        { role: 'user', parts: [{ kind: 'text', text: 'fix <system-reminder>HIDDEN</system-reminder>' }] },
        { role: 'user', parts: [{ kind: 'text', text: '# AGENTS.md instructions for /p\nHIDDEN' }] },
        { role: 'user', parts: [{ kind: 'tool_result', toolCallId: '1', content: 'OUTPUT' }] },
        ...Array.from({ length: 50 }, () => ({ role: 'user', parts: [{ kind: 'text', text: 'u'.repeat(5000) }] })),
      ],
    } as unknown as SessionIR;
    const text = tagExcerpt(session);
    expect(text).not.toMatch(/ASSISTANT|OUTPUT|HIDDEN/);
    expect(text.length).toBeLessThan(4200);
  });

  it('searches with the terms and the order the model gives, ignoring numbers it made up', async () => {
    const local = (await import('../src/search.js')).searchSessions('the', { limit: 20 });
    expect(local.length).toBeGreaterThan(1);
    replies.push(answer({ items: [] }), answer({ items: [99, -1, 0.5, 1] }));
    const hits = await searchWithModel('the', { limit: 20 });
    expect(hits.map((h) => h.sessionId)).toEqual([local[1], local[0], ...local.slice(2)].map((h) => h.sessionId));
    expect(requests[0].body.model).toBe('claude-haiku-5-5');
    expect(requests[0].body.messages).toEqual([{ role: 'user', content: 'the' }]);
  });
});
