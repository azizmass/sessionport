import Database from 'better-sqlite3';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { restoreSession, trashDir, trashSession } from '../src/hub/trash.js';
import { opencodeDbPath } from '../src/paths.js';
import { getReader } from '../src/tools.js';
import { createOpenCodeFixture, createOpenCodeV2Fixture } from './fixtures/gen-fixtures.js';

const realHome = process.env.HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sp-trash-'));
  process.env.HOME = home;
});
afterEach(() => {
  process.env.HOME = realHome;
  rmSync(home, { recursive: true, force: true });
});

const listing = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).sort();

describe('Claude', () => {
  it('moves the transcript and its folder to the trash, and back', () => {
    const projects = join(home, '.claude', 'projects');
    cpSync(resolve('test/fixtures/claude-projects'), projects, { recursive: true });
    mkdirSync(join(projects, 'test-project', 'claude-test', 'subagents'), { recursive: true });
    writeFileSync(join(projects, 'test-project', 'claude-test', 'subagents', 'a.jsonl'), '{}\n');
    const before = listing(projects);

    const name = trashSession('claude', 'claude-test');
    expect(listing(projects).filter((f) => f.includes('claude-test'))).toEqual([]);
    expect(listing(projects)).toHaveLength(before.length - 4);
    expect(statSync(join(trashDir(), name)).mode & 0o777).toBe(0o700);

    expect(restoreSession(name)).toEqual({ tool: 'claude', id: 'claude-test' });
    expect(listing(projects)).toEqual(before);
    expect(readdirSync(trashDir())).toEqual([]);
  });

  it('does not overwrite a session that was written again', () => {
    const file = join(home, '.claude', 'projects', 'p', 'one.jsonl');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'old');
    const name = trashSession('claude', 'one');
    writeFileSync(file, 'new');
    expect(() => restoreSession(name)).toThrow('exists again');
    expect(readFileSync(file, 'utf-8')).toBe('new');
    expect(readFileSync(join(trashDir(), name, '0_one.jsonl'), 'utf-8')).toBe('old');
  });

  it('takes every copy, skips what cannot be read, and gives back links as links', () => {
    const projects = join(home, '.claude', 'projects');
    mkdirSync(join(projects, 'a'), { recursive: true });
    mkdirSync(join(projects, 'b'));
    symlinkSync('nowhere', join(projects, '0-dangling'));
    writeFileSync(join(home, 'target'), 'linked');
    symlinkSync('../../../target', join(projects, 'a', 'rows.db.jsonl'));
    writeFileSync(join(projects, 'b', 'rows.db.jsonl'), 'copy');
    mkdirSync(join(projects, 'b', 'rows.db'));
    const before = listing(projects);
    const name = trashSession('claude', 'rows.db');
    expect(listing(projects)).toEqual(['0-dangling', 'a', 'b']);
    restoreSession(name);
    expect(listing(projects)).toEqual(before);
    expect(readFileSync(join(projects, 'a', 'rows.db.jsonl'), 'utf-8')).toBe('linked');
    expect(readFileSync(join(projects, 'b', 'rows.db.jsonl'), 'utf-8')).toBe('copy');
  });

  it('never takes an id or a trash name for a path', () => {
    mkdirSync(join(home, '.claude', 'projects', 'p'), { recursive: true });
    writeFileSync(join(home, '.claude', 'secret.jsonl'), 'x');
    expect(() => trashSession('claude', '../../secret')).toThrow('not found');
    expect(() => trashSession('constructor', 'x')).toThrow('cannot be deleted');
    expect(() => restoreSession('../x')).toThrow('Not a trash folder name');
    expect(existsSync(join(home, '.claude', 'secret.jsonl'))).toBe(true);
    expect(readdirSync(trashDir())).toEqual([]);
  });
});

it('moves a Codex rollout and takes its lines out of the index, and back', () => {
  const codex = join(home, '.codex');
  const id = '019aaaaa-0000-7000-8000-000000000001';
  const rollout = join(codex, 'sessions', '2026', '01', '02', `rollout-2026-01-02T03-04-05-${id}.jsonl`);
  mkdirSync(dirname(rollout), { recursive: true });
  cpSync(resolve('test/fixtures/codex-test.jsonl'), rollout);
  const line = (session: string, name: string) => JSON.stringify({ id: session, thread_name: name, updated_at: '2026-01-02T03:04:05Z' }) + '\n';
  const other = line('019aaaaa-0000-7000-8000-000000000002', 'other') + 'damaged\n';
  writeFileSync(join(codex, 'session_index.jsonl'), line(id, 'old name') + other + line(id, 'new name'));

  // The index cannot be replaced: the session stays where it was.
  chmodSync(codex, 0o500);
  expect(() => trashSession('codex', id)).toThrow('EACCES');
  chmodSync(codex, 0o700);
  expect(existsSync(rollout)).toBe(true);
  expect(readdirSync(trashDir())).toEqual([]);

  const name = trashSession('codex', id);
  expect(existsSync(rollout)).toBe(false);
  expect(readFileSync(join(codex, 'session_index.jsonl'), 'utf-8')).toBe(other);
  expect(() => trashSession('codex', id)).toThrow('not found');

  restoreSession(name);
  expect(getReader('codex').readSession(id).id).toBeTruthy();
  expect(readFileSync(join(codex, 'session_index.jsonl'), 'utf-8')).toBe(other + line(id, 'old name') + line(id, 'new name'));
  expect(listing(codex).filter((f) => f.includes('sessionport'))).toEqual([]);
});

describe('OpenCode', () => {
  const dump = () => {
    const db = new Database(opencodeDbPath(), { readonly: true });
    const names = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).pluck().all() as string[];
    const rows = names.map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all()]);
    db.close();
    return Object.fromEntries(rows) as Record<string, unknown[]>;
  };

  it('deletes every row of a v2 session, also from tables it does not know, and restores them exactly', () => {
    mkdirSync(dirname(opencodeDbPath()), { recursive: true });
    createOpenCodeV2Fixture(opencodeDbPath());
    const db = new Database(opencodeDbPath());
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE,
        ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY (message_id, ordinal));
      INSERT INTO session_part VALUES ('msg_v2_001', 'ses_v2fixture', 0, 'text', NULL, 1, 1, '{"type":"text","text":"é"}');
      CREATE TABLE future (session_id TEXT REFERENCES session_v2(id) ON DELETE CASCADE, value, raw BLOB);
      INSERT INTO future VALUES ('ses_v2fixture', 9007199254740993, x'00ff'), ('ses_v2fixture', 1.5, NULL);
      CREATE TABLE automation (id TEXT, session_id TEXT);
      INSERT INTO automation VALUES ('a', 'ses_v2fixture');
      INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated)
        VALUES ('ses_other', 'proj-v2', 's', '/x', 'Other', '2', 1, 1);
      INSERT INTO session_message VALUES ('msg_other', 'ses_other', 'user', 0, 1, 1, '{}');
      INSERT OR IGNORE INTO event_sequence VALUES ('ses_v2fixture', 3, NULL);
    `);
    db.close();
    const before = dump();

    const name = trashSession('opencode', 'ses_v2fixture');
    const after = dump();
    expect(after.automation).toEqual(before.automation);
    expect(after.project).toEqual(before.project);
    expect(after.session_v2.length).toBe(before.session_v2.length - 1);
    expect(JSON.stringify({ ...after, automation: [] })).not.toContain('ses_v2fixture');
    expect(JSON.stringify(after.session_message)).toContain('msg_other');

    restoreSession(name);
    expect(dump()).toEqual(before);
    expect(readdirSync(trashDir())).toEqual([]);
  });

  it('covers the older tables, and keeps the trash when the session exists again', () => {
    mkdirSync(dirname(opencodeDbPath()), { recursive: true });
    createOpenCodeFixture(opencodeDbPath());
    const before = dump();
    const name = trashSession('opencode', 'test-opencode-001');
    expect(dump()).toEqual({ message: [], part: [], session: [] });
    const db = new Database(opencodeDbPath());
    db.exec(`INSERT INTO session (id, time_created, time_updated) VALUES ('test-opencode-001', 1, 1)`);
    expect(() => restoreSession(name)).toThrow('exists in OpenCode again');
    db.exec('DELETE FROM session');
    db.close();
    restoreSession(name);
    expect(dump()).toEqual(before);
  });

  it('leaves nothing behind for a session that is not there', () => {
    mkdirSync(dirname(opencodeDbPath()), { recursive: true });
    createOpenCodeV2Fixture(opencodeDbPath());
    expect(() => trashSession('opencode', 'nope')).toThrow('not found');
    expect(readdirSync(trashDir())).toEqual([]);
  });
});
