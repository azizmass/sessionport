import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { MessageIR, PartIR, SessionIR } from '../src/ir/types.js';
import { callFiles } from '../src/ir/files.js';
import { ClaudeImporter } from '../src/importers/claude.js';
import { ClaudeReader } from '../src/readers/claude.js';
import { compactSession } from '../src/render/compact.js';
import { diffSessions } from '../src/diff/engine.js';
import { clean, diffBlocks, diffLines } from '../src/diff/blocks.js';
import { lcs } from '../src/diff/lcs.js';
import { renderDiffTerminal } from '../src/diff/terminal.js';
import { createProgram } from '../src/cli/commands.js';
import { resolveSession } from '../src/cli/diff.js';

let nextId = 0;
const message = (role: MessageIR['role'], ...parts: PartIR[]): MessageIR => ({
  id: `m${nextId++}`,
  role,
  timestamp: 1_700_000_000_000 + nextId,
  parts,
});
const text = (t: string): PartIR => ({ kind: 'text', text: t });
const call = (id: string, name: string, input: unknown): PartIR => ({ kind: 'tool_call', id, name, input });
const result = (id: string, content: string): PartIR => ({ kind: 'tool_result', toolCallId: id, content });
const session = (messages: MessageIR[], extra: Partial<SessionIR> = {}): SessionIR => ({
  id: 's',
  sourceTool: 'opencode',
  title: 'T',
  createdAt: 1,
  updatedAt: 1,
  messages,
  ...extra,
});
const ops = (a: SessionIR, b: SessionIR) => diffSessions(a, b).entries.map((e) => e.op);

describe('lcs', () => {
  it('matches a textbook result and never pairs undefined', () => {
    const a = [...'ABCBDAB'];
    const b = [...'BDCABA'];
    const pairs = lcs(a, b);
    expect(pairs).toHaveLength(4);
    pairs.forEach(([i, j], k) => {
      expect(a[i]).toBe(b[j]);
      if (k > 0) expect(i > pairs[k - 1][0] && j > pairs[k - 1][1]).toBe(true);
    });
    expect(lcs([undefined, 'x'], [undefined, 'x'])).toEqual([[1, 1]]);
    expect(lcs([], ['x'])).toEqual([]);
  });

  it('stays fast on large repetitive and disjoint input', () => {
    const start = performance.now();
    const repetitive = Array.from({ length: 100_000 }, (_, i) => String(i % 2));
    expect(lcs(['p', ...repetitive, 'q'], [...repetitive, 'r']).length).toBeGreaterThan(90_000);
    expect(lcs(repetitive, Array.from({ length: 100_000 }, (_, i) => `b${i}`))).toEqual([]);
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe('diffSessions', () => {
  const original = session([
    message('user', text('Fix the login bug')),
    message(
      'assistant',
      text('Looking.'),
      call('read:1', 'read', { filePath: '/p/a.ts' }),
      result('read:1', 'one\ntwo'),
      call('b1', 'bash', { command: 'npm test' }),
      result('b1', ''),
    ),
    message('assistant', text('Done.')),
  ], { cwd: '/p' });

  it('finds no difference between a session and its copy imported into another tool', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-diff-'));
    try {
      const { sessionId } = new ClaudeImporter(dir).importSession(original);
      const imported = new ClaudeReader(dir).readSession(sessionId);
      expect(imported.messages.length).not.toBe(original.messages.length);
      const diff = diffSessions(original, imported);
      expect(diff.entries.every((e) => e.op === 'same')).toBe(true);
      expect(diff.toolCalls).toEqual([]);
      // Compacted before import: calls change, nothing goes missing.
      const compact = new ClaudeImporter(dir).importSession(compactSession(original)).sessionId;
      const shortened = diffSessions(original, new ClaudeReader(dir).readSession(compact));
      expect(shortened.counts.tool).toEqual({ same: 0, changed: 2, added: 0, removed: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports added, removed and changed steps around unchanged ones', () => {
    const a = session([message('user', text('start')), message('user', text('drop this')), message('assistant', text('the quick brown fox jumps')), message('user', text('end'))]);
    const b = session([message('user', text('start')), message('assistant', text('the quick red fox jumps')), message('user', text('end')), message('user', text('more'))]);
    expect(ops(a, b)).toEqual(['same', 'removed', 'changed', 'same', 'added']);
  });

  it('pairs an edited step that follows many inserted ones', () => {
    const inserted = Array.from({ length: 30 }, (_, i) => message('assistant', text(`inserted${i}`)));
    const a = session([message('user', text('alpha beta gamma delta'))]);
    const b = session([...inserted, message('user', text('alpha beta gamma epsilon'))]);
    expect(diffSessions(a, b).counts.message).toEqual({ same: 0, changed: 1, added: 30, removed: 0 });
  });

  it('does not call unrelated short calls edits of each other', () => {
    const run = (...commands: string[]) => session(commands.map((command) => message('assistant', call(`c${nextId}`, 'Bash', { command }))));
    const read = (path: string) => session([message('assistant', call(`c${nextId}`, 'Read', { file_path: path }))]);
    expect(ops(run('pwd'), run('rm -rf build'))).toEqual(['removed', 'added']);
    expect(ops(run('pwd', 'npm run build'), run('git status', 'npm run build --all pwd'))).toEqual(['removed', 'added', 'changed']);
    expect(ops(read('/home/u/p/a.ts'), read('/home/u/p/z.md'))).toEqual(['removed', 'added']);
  });

  it('tells a failed call without output from a successful one', () => {
    const run = (isError: boolean) => session([message('assistant', call('1', 'Bash', { command: 'x' }), { kind: 'tool_result', toolCallId: '1', content: '', isError })]);
    expect(ops(run(true), run(false))).toEqual(['changed']);
  });

  it('compares files relative to each checkout, and finds them in compacted edits', () => {
    const edit = (path: string) => message('assistant', call('e', 'Edit', { file_path: path, old_string: 'a', new_string: 'b' }));
    const a = session([edit('/one/src/x.ts'), edit('/one/only-a.ts')], { cwd: '/one' });
    const b = session([edit('/two/src/x.ts')], { cwd: '/two/' });
    expect(diffSessions(a, b).files.modified).toEqual({ onlyA: ['only-a.ts'], onlyB: [], both: ['src/x.ts'] });
    expect(diffSessions(a, compactSession(a)).files.modified.onlyA).toEqual([]);
  });

  it('sums recorded tokens and leaves unrecorded ones undefined', () => {
    const a = session([{ ...message('assistant', text('x')), tokens: { input: 5, output: 1 } }, { ...message('assistant', text('y')), tokens: { input: 7 } }]);
    const rows = diffSessions(a, session([message('user', text('x'))])).metrics;
    expect(rows.find((m) => m.label === 'Input tokens')).toEqual({ label: 'Input tokens', a: 12, b: undefined });
    expect(rows.some((m) => m.label === 'Cache read tokens')).toBe(false);
  });
});

describe('callFiles on compacted calls', () => {
  const files = (name: string, input: unknown) => callFiles({ kind: 'tool_call', id: '1', name, input });
  it('reads the path back, also when wrapped by an import', () => {
    expect(files('Read', '/a b.ts').read).toEqual(['/a b.ts']);
    expect(files('Edit', { input: 'edit /a.ts' }).modified).toEqual(['/a.ts']);
    expect(files('MultiEdit', '{"file_path":"/a.ts","edits":[{"old...').modified).toEqual(['/a.ts']);
    expect(files('Read', '{"filePath":"\\q"')).toEqual({ read: [], modified: [] });
    expect(files('edit', { path: '/a.ts' }).modified).toEqual(['/a.ts']);
    expect(files('apply_patch', '*** Begin Patch\n*** Update File: /x/Login...').modified).toEqual([]);
    expect(files('exec', '/a.ts')).toEqual({ read: [], modified: [] });
  });
});

describe('rendering', () => {
  it('collapses unchanged lines and cuts long lines around the difference', () => {
    const body = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    const long = 'z'.repeat(1000);
    const a = session([message('user', text([...body, `${long}A`].join('\n')))]);
    const b = session([message('user', text([...body, `${long}B`].join('\n')))]);
    const [block] = [...diffBlocks(diffSessions(a, b))];
    if (block.type !== 'entry') throw new Error('expected an entry');
    expect(block.rows[0]).toEqual({ op: 'gap', count: 17 });
    const last = block.rows[block.rows.length - 1];
    expect(last).toMatchObject({ op: 'changed', a: expect.stringMatching(/zA$/), b: expect.stringMatching(/zB$/) });
  });

  it('says how much of a very long entry is hidden', () => {
    const b = session([message('user', text(Array.from({ length: 500 }, (_, i) => `l${i}`).join('\n')))]);
    const [block] = [...diffBlocks(diffSessions(session([]), b))];
    expect(block).toMatchObject({ type: 'entry', op: 'added', hidden: 300 });
  });

  it('strips control sequences from session content everywhere, and colours only on request', () => {
    const evil = '\x1b[2J\x1b]0;owned\x07\x9b31mhi\u202e\rthere';
    const a = session([message('assistant', text(evil), call('1', `tool${evil}`, { file_path: evil }))], { title: evil });
    const diff = diffSessions(a, session([message('assistant', call('2', 'Read', { file_path: `/x${evil}` }))]), { a: evil });
    const out = renderDiffTerminal(diff, diffBlocks(diff));
    expect(out).toContain('hi');
    expect(out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/);
    expect(renderDiffTerminal(diff, diffBlocks(diff), true)).toContain('\x1b[31m');
    expect(clean('a\tb\r\nc')).toBe('a\tb\nc');
  });

  it('keeps line pairs in order', () => {
    expect(diffLines('a\nb\nc', 'a\nx\nc\nd')).toEqual([
      { op: 'same', a: 'a', b: 'a' },
      { op: 'changed', a: 'b', b: 'x' },
      { op: 'same', a: 'c', b: 'c' },
      { op: 'added', b: 'd' },
    ]);
  });
});

describe('diff command', () => {
  let home: string;
  const before = process.env.HOME;
  const claude = (project: string, id: string, prompt: string): void => {
    const dir = join(home, '.claude', 'projects', project);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.jsonl`), JSON.stringify({ type: 'user', uuid: id, sessionId: id, message: { role: 'user', content: prompt } }) + '\n');
  };
  const codex = (id: string): void => {
    const dir = join(home, '.codex', 'sessions', '2026', '01', '01');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { session_id: id } }) + '\n');
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sp-home-'));
    process.env.HOME = home;
    claude('p', 'one', 'hello');
    claude('p', 'two', 'goodbye');
  });
  afterEach(() => {
    process.env.HOME = before;
    rmSync(home, { recursive: true, force: true });
  });

  it('resolves ids, and refuses missing, partial and ambiguous ones', () => {
    codex('two');
    codex('11111111-2222-3333-4444-555555555555');
    expect(() => resolveSession('codex:555555555555')).toThrow('use the full id');
    expect(resolveSession('one').name).toBe('claude:one');
    expect(resolveSession('claude:two').name).toBe('claude:two');
    expect(resolveSession('two', 'codex').name).toBe('codex:two');
    expect(() => resolveSession('two')).toThrow('claude:two, codex:two');
    expect(() => resolveSession('missing')).toThrow('not found in any tool');
    expect(() => resolveSession('codex:tw')).toThrow('use the full id');
    expect(() => resolveSession('nope:one')).toThrow('Unknown source');
    expect(() => resolveSession('claude:')).toThrow('empty');
  });

  it('writes the HTML report to the given file', () => {
    const out = join(home, 'new', 'diff.html');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    createProgram().parse(['node', 'sp', 'diff', 'claude:one', 'two', '--format', 'html', '--out', out]);
    log.mockRestore();
    const html = readFileSync(out, 'utf-8');
    expect(html).toContain('hello');
    expect(html).toContain('goodbye');
  });
});

describe('cost comparison', () => {
  const costRow = (a: SessionIR, b: SessionIR) =>
    diffSessions(a, b).metrics.find((m) => m.label.startsWith('Estimated cost'));
  const priced = (id: string): SessionIR => ({
    id: 's', sourceTool: 'claude', title: 't', createdAt: 1, updatedAt: 1,
    messages: [{
      id: 'm', role: 'assistant', timestamp: Date.now(), model: { provider: 'x', id },
      tokens: { input: 1000 }, parts: [{ kind: 'text', text: 'x' }],
    }],
  });

  it('prices known models and leaves unknown ones, or sessions without usage, out', () => {
    const known = priced('claude-opus-5');
    expect(costRow(known, priced('no-such-model'))).toMatchObject({ a: expect.any(Number), b: undefined });
    expect(costRow(known, known)!.a).toBeGreaterThan(0);
    const none = { ...known, messages: [] };
    expect(costRow(none, none)).toBeUndefined();
  });
});
