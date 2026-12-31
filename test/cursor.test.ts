import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import Database from 'better-sqlite3';
import { CursorReader } from '../src/readers/cursor.js';

const T0 = 1_700_000_000_000;
const iso = (offset: number) => new Date(T0 + offset).toISOString();

let dir: string;
let reader: CursorReader;

function kv(file: string, table: string, rows: Record<string, unknown>): void {
  const db = new Database(file);
  db.exec(`CREATE TABLE ${table} (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)`);
  const insert = db.prepare(`INSERT INTO ${table} VALUES (?, ?)`);
  for (const [key, value] of Object.entries(rows)) {
    insert.run(key, value === null || typeof value === 'string' ? value : Buffer.from(JSON.stringify(value)));
  }
  db.close();
}

function workspace(name: string, folder: string, composerIds: string[]): void {
  const path = join(dir, 'workspaceStorage', name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'workspace.json'), JSON.stringify({ folder }));
  kv(join(path, 'state.vscdb'), 'ItemTable', {
    'composer.composerData': { allComposers: composerIds.map((composerId) => ({ composerId })) },
  });
}

const tool = (toolFormerData: object) => ({ type: 2, text: '', toolFormerData });

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'sp-cursor-'));
  mkdirSync(join(dir, 'globalStorage'));

  const bubbles: Record<string, unknown> = {
    u1: { type: 1, text: 'Fix the login bug', createdAt: iso(1), modelInfo: { modelName: 'gpt-x' } },
    a1: {
      type: 2,
      text: 'Looking.',
      createdAt: iso(2),
      thinking: { text: 'hmm' },
      tokenCount: { inputTokens: 10, outputTokens: 5 },
      toolFormerData: {
        name: 'run_terminal_command_v2',
        toolCallId: 'call_1\nfc_1',
        status: 'completed',
        params: '{"command":"npm test"}',
        result: '{"output":"1 failed","exitCode":1}',
      },
    },
    broken: '{not json',
    failed: tool({
      name: 'read_file_v2',
      toolCallId: 'call_2',
      status: 'error',
      params: '',
      rawArgs: '{"path":"x"}',
      error: '{"clientVisibleErrorMessage":"no such file"}',
    }),
    running: tool({ name: 'edit_file_v2', toolCallId: 'call_3', status: 'loading', rawArgs: '{"pa' }),
    pruned: tool({ name: 'grep', toolCallId: 'call_4', status: 'completed', params: '{}' }),
    raw: tool({ name: 'glob', toolCallId: 'call_5', status: 'completed', params: '{}', result: '{"files":[]}' }),
    empty: { type: 2, text: '', errorDetails: { message: 'x' }, tokenCount: { inputTokens: 0, outputTokens: 0 } },
    u2: { type: 1, text: 'thanks', createdAt: iso(3), modelInfo: { modelName: 'default' } },
    a2: { type: 2, text: 'Done.', createdAt: iso(4), tokenCount: { inputTokens: 0, outputTokens: 0 } },
  };
  const order = ['u1', 'a1', 'missing', ...Object.keys(bubbles).slice(2)];
  kv(join(dir, 'globalStorage', 'state.vscdb'), 'cursorDiskKV', {
    'composerData:new': {
      composerId: 'new',
      createdAt: T0,
      lastUpdatedAt: T0 + 100,
      modelConfig: { modelName: 'default' },
      fullConversationHeadersOnly: order.map((bubbleId) => ({ bubbleId })),
    },
    ...Object.fromEntries(Object.entries(bubbles).map(([id, b]) => [`bubbleId:new:${id}`, b])),
    'bubbleId:new:orphan': { type: 2, text: 'an answer the user replaced' },
    'composerData:old': {
      composerId: 'old',
      name: 'Old chat',
      createdAt: T0 - 1000,
      modelConfig: { modelName: 'claude-y' },
      conversation: [
        { bubbleId: 'o1', type: 1, text: 'hi', timingInfo: { clientStartTime: T0 - 900 } },
        { bubbleId: 'o2', type: 2, text: 'hello' },
      ],
    },
    'composerData:draft': { composerId: 'draft', createdAt: T0, fullConversationHeadersOnly: [] },
    'composerData:corrupt': '{oops',
    'composerData:null': null,
  });

  mkdirSync(join(dir, 'workspaceStorage', 'a-damaged'), { recursive: true });
  workspace('b-other', pathToFileURL('/work/other').href, ['old']);
  workspace('c-remote', 'vscode-remote://ssh/x', ['new']);
  workspace('d-mine', pathToFileURL('/work/my app').href, ['new']);
  reader = new CursorReader(dir);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('CursorReader', () => {
  it('lists chats that have messages, newest first', () => {
    const sessions = reader.listSessions();
    expect(sessions.map((s) => [s.id, s.title, s.model, s.updatedAt])).toEqual([
      ['new', 'Fix the login bug', undefined, T0 + 100],
      ['old', 'Old chat', 'claude-y', T0 - 1000],
    ]);
  });

  it('follows the header order and drops missing, damaged, replaced and empty bubbles', () => {
    const session = reader.readSession('new');
    expect(session.messages.map((m) => m.id)).toEqual(['u1', 'a1', 'failed', 'running', 'pruned', 'raw', 'u2', 'a2']);
    expect(session.title).toBe('Fix the login bug');
    expect(session.cwd).toBe('/work/my app');
    expect(session.model).toEqual({ provider: 'cursor', id: 'gpt-x' });
  });

  it('converts one bubble to one message', () => {
    const [user, answer] = reader.readSession('new').messages;
    expect(user).toMatchObject({ role: 'user', timestamp: T0 + 1, parts: [{ kind: 'text', text: 'Fix the login bug' }] });
    expect(answer).toEqual({
      id: 'a1',
      role: 'assistant',
      timestamp: T0 + 2,
      model: { provider: 'cursor', id: 'gpt-x' },
      tokens: { input: 10, output: 5 },
      parts: [
        { kind: 'reasoning', text: 'hmm' },
        { kind: 'text', text: 'Looking.' },
        { kind: 'tool_call', id: 'call_1', name: 'run_terminal_command_v2', input: { command: 'npm test' } },
        { kind: 'tool_result', toolCallId: 'call_1', content: '1 failed', isError: true },
      ],
    });
  });

  it('forgets the model when the next prompt does not name one, and omits zero token counts', () => {
    const last = reader.readSession('new').messages.at(-1);
    expect(last?.model).toBeUndefined();
    expect(last?.tokens).toBeUndefined();
  });

  it('keeps failed, unfinished and pruned tool calls', () => {
    const parts = Object.fromEntries(reader.readSession('new').messages.map((m) => [m.id, m.parts]));
    expect(parts.failed).toEqual([
      { kind: 'tool_call', id: 'call_2', name: 'read_file_v2', input: { path: 'x' } },
      { kind: 'tool_result', toolCallId: 'call_2', content: 'no such file', isError: true },
    ]);
    expect(parts.running).toEqual([{ kind: 'tool_call', id: 'call_3', name: 'edit_file_v2', input: '{"pa' }]);
    expect(parts.pruned[1]).toMatchObject({ content: '[output not stored by Cursor]', isError: false });
    expect(parts.raw[1]).toMatchObject({ content: '{"files":[]}', isError: false });
  });

  it('reads the older format with bubbles inside the composer', () => {
    const session = reader.readSession('old');
    expect(session.messages.map((m) => [m.id, m.role, m.timestamp])).toEqual([
      ['o1', 'user', T0 - 900],
      ['o2', 'assistant', T0 - 1000],
    ]);
    expect(session.cwd).toBe('/work/other');
  });

  it('reports what is absent', () => {
    expect(() => reader.readSession('nope')).toThrow('Cursor session not found: nope');
    expect(() => reader.readSession('corrupt')).toThrow('damaged');
    const none = new CursorReader(join(dir, 'nowhere'));
    expect(none.listSessions()).toEqual([]);
    expect(() => none.readSession('x')).toThrow('Cannot open Cursor database');
  });
});
