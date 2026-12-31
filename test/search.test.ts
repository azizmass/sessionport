import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { execFile } from 'child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { promisify } from 'util';
import { listStamps, searchSessions, updateIndex } from '../src/search.js';
import { relatedTerms } from '../src/search-terms.js';
import { addTags } from '../src/tags/store.js';
import { createOpenCodeFixture, createOpenCodeV2Fixture } from './fixtures/gen-fixtures.js';

const realHome = process.env.HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sessionport-search-'));
  process.env.HOME = home;
});

afterEach(() => {
  process.env.HOME = realHome;
  rmSync(home, { recursive: true, force: true });
});

type Block = Record<string, unknown>;
type Turn = [role: 'user' | 'assistant', content: string | Block[]];

function lines(turns: Turn[], day = 1): string {
  return turns
    .map(([role, content], i) =>
      JSON.stringify({
        type: role,
        uuid: `${role}-${i}`,
        cwd: '/work/app',
        timestamp: new Date(Date.UTC(2026, 0, day, 0, i)).toISOString(),
        message: { role, content },
      }),
    )
    .map((line) => line + '\n')
    .join('');
}

function claude(id: string, turns: Turn[], day?: number, project = 'app'): string {
  const dir = join(home, '.claude', 'projects', project);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  writeFileSync(path, lines(turns, day));
  return path;
}

function codex(id: string, text: string, names: string[]): void {
  const dir = join(home, '.codex', 'sessions', '2026', '01', '02');
  mkdirSync(dir, { recursive: true });
  const timestamp = '2026-01-02T00:00:00.000Z';
  const payload = { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
  writeFileSync(join(dir, `rollout-${id}.jsonl`), JSON.stringify({ type: 'response_item', timestamp, payload }));
  const index = names.map((thread_name, i) =>
    JSON.stringify({ id, thread_name, updated_at: `2026-01-02T00:0${i}:00.000Z` }),
  );
  writeFileSync(join(home, '.codex', 'session_index.jsonl'), index.join('\n'));
}

function opencodeDb(create: (path: string) => void): Database.Database {
  const dir = join(home, '.local', 'share', 'opencode');
  mkdirSync(dir, { recursive: true });
  create(join(dir, 'opencode.db'));
  return new Database(join(dir, 'opencode.db'));
}

const ids = (query: string, filters = {}) => searchSessions(query, filters).map((h) => h.sessionId);

describe('relatedTerms', () => {
  it('recognises other forms of a word', () => {
    expect(relatedTerms('debugged')).toContain('fix');
    expect(relatedTerms('Connections')).toContain('econnrefused');
    expect(relatedTerms('issues')).toContain('bug');
    expect(relatedTerms('databases')).toContain('postgres');
    expect(relatedTerms('giraffe')).toEqual([]);
  });

  it('goes from the general word to the specific one only', () => {
    expect(relatedTerms('postgres')).toContain('postgresql');
    expect(relatedTerms('postgres')).not.toContain('mysql');
    expect(relatedTerms('database')).not.toContain('database');
  });
});

describe('searchSessions', () => {
  it('finds a session that is about the query in other words', () => {
    claude('wanted', [['user', 'the api does not start'], ['assistant', 'I fixed the postgres ECONNREFUSED.']]);
    claude('word-database', [['user', 'draw a picture of a database for my slides'], ['assistant', 'Drawn.']]);
    claude('word-issues', [['user', 'list the open issues on github'], ['assistant', 'There are three.']]);
    claude('unrelated', [['user', 'rename the button'], ['assistant', 'Renamed.']]);

    const hits = searchSessions('sessions where I debugged database connection issues');
    expect(hits[0]).toMatchObject({ source: 'claude', sessionId: 'wanted', cwd: '/work/app' });
    expect(hits[0].snippet).toBe('I fixed the postgres ECONNREFUSED.');
    expect(hits[0].updatedAt).toBe(Date.UTC(2026, 0, 1, 0, 1));
    expect(hits.map((h) => h.sessionId)).not.toContain('unrelated');
  });

  it('never reads a query as FTS5 syntax', () => {
    claude('one', [['user', 'use better-sqlite3 in src/a.ts, not foobar'], ['assistant', 'AND so it is: key a:b']]);
    for (const query of ['AND', 'better-sqlite3', 'src/a.ts', 'a:b', '"src/a.ts, not foobar"', 'title:sqlite3 key']) {
      expect(ids(query), query).toEqual(['one']);
    }
    for (const query of ['', '  ', '"', '""', '(', '*', '🎉🎉', '\0']) expect(ids(query), query).toEqual([]);
    for (const query of ['foo*', 'NEAR(', 'NEAR(a b, 2)', '-x', '^x', 'a"b', 'x\0y', '{title}: x', 'OR OR']) {
      expect(() => ids(query, { extraTerms: ['"', 'q"x', '\0', 'NOT ('] }), query).not.toThrow();
    }
    expect(ids('foo*')).toEqual([]);
    expect(ids('"not better"')).toEqual([]);
  });

  it('searches for stopwords only when there is nothing else', () => {
    claude('one', [['user', 'where was it']]);
    claude('two', [['user', 'tailwind colours']]);
    expect(ids('where tailwind')).toEqual(['two']);
    expect(ids('where')).toEqual(['one']);
  });

  it('finds files and tool calls, but not outputs, reasoning or injected text', () => {
    claude('one', [
      ['user', 'set up hosting'],
      ['user', 'please go on <system-reminder>zebra</system-reminder>'],
      ['user', '<command-name>walrus</command-name>'],
      [
        'assistant',
        [
          { type: 'thinking', thinking: 'ocelot' },
          { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'terraform apply', nested: [{ a: 'lynx' }] } },
          { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/work/app/billing.ts', new_string: 'x' } },
        ],
      ],
      ['user', [{ type: 'tool_result', tool_use_id: 't1', content: 'narwhal' }]],
    ]);
    for (const query of ['terraform', 'lynx', 'billing.ts', 'app/billing.ts']) expect(ids(query), query).toEqual(['one']);
    for (const query of ['zebra', 'walrus', 'ocelot', 'narwhal']) expect(ids(query), query).toEqual([]);
  });

  it('filters by source and tag before it applies the limit', () => {
    for (let i = 0; i < 4; i++) claude(`c${i}`, [['user', 'giraffe giraffe giraffe']], i + 1);
    codex('0199-codex', 'a long story in which a giraffe is mentioned', ['Zoo']);
    addTags('claude', 'c1', ['africa']);

    expect(ids('giraffe')).toHaveLength(5);
    expect(ids('giraffe', { limit: 2 })).toEqual(['c3', 'c2']);
    expect(ids('giraffe', { limit: 1, sources: ['codex'] })).toEqual(['0199-codex']);
    expect(ids('giraffe', { limit: 1, tag: 'Africa' })).toEqual(['c1']);
    expect(ids('giraffe', { tag: 'nothing' })).toEqual([]);
    expect(() => ids('giraffe', { sources: ['nope'] })).toThrow('Unknown source');
  });

  it('counts extra terms as a weaker match', () => {
    claude('extra', [['user', 'the okapi is here']]);
    claude('exact', [['user', 'the giraffe is here']]);
    expect(ids('giraffe', { extraTerms: ['okapi'] })).toEqual(['exact', 'extra']);
  });
});

describe('updateIndex', () => {
  it('reads only new and changed sessions and drops deleted ones', () => {
    const one = claude('one', [['user', 'about giraffes']]);
    claude('two', [['user', 'about okapis']]);
    expect(updateIndex()).toEqual({ indexed: 2, removed: 0, total: 2 });
    expect(updateIndex()).toEqual({ indexed: 0, removed: 0, total: 2 });

    appendFileSync(one, lines([['user', 'and now a pangolin']]));
    expect(updateIndex()).toEqual({ indexed: 1, removed: 0, total: 2 });
    expect(ids('pangolin')).toEqual(['one']);

    writeFileSync(one, lines([['user', 'only lynxes']]));
    expect(ids('giraffe')).toEqual([]);
    expect(ids('lynx')).toEqual(['one']);
    expect(ids('okapi')).toEqual(['two']);

    rmSync(one);
    expect(updateIndex({ sources: ['codex'] })).toEqual({ indexed: 0, removed: 0, total: 0 });
    expect(updateIndex()).toEqual({ indexed: 0, removed: 1, total: 1 });
    expect(ids('lynx')).toEqual([]);
    expect(ids('okapi')).toEqual(['two']);
  });

  it('reports a session or a source it cannot read and goes on', () => {
    claude('one', [['user', 'about giraffes']]);
    codex('0199-codex', 'text', ['Name']);
    // A directory in place of the rollout can be listed, not read.
    const rollout = join(home, '.codex', 'sessions', '2026', '01', '02', 'rollout-0199-codex.jsonl');
    rmSync(rollout);
    mkdirSync(rollout);
    const db = join(home, '.local', 'share', 'opencode');
    mkdirSync(db, { recursive: true });
    writeFileSync(join(db, 'opencode.db'), 'not a database, but long enough to be looked at as one');

    const errors: string[] = [];
    const progress: number[][] = [];
    const result = updateIndex({ onError: (m) => errors.push(m), onProgress: (...p) => progress.push(p) });
    expect(result).toEqual({ indexed: 1, removed: 0, total: 1 });
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatch(/^Skipped opencode: /);
    expect(errors[1]).toMatch(/^Skipped codex session 0199-codex: /);
    expect(progress).toEqual([[1, 2], [2, 2]]);
  });

  it('reports a malformed session and indexes the others', () => {
    claude('good', [['user', 'zebra crossing']]);
    claude('number', [['user', [{ type: 'text', text: 123 }]]]);
    claude('tool', [['assistant', [{ type: 'tool_use', id: '1', name: 5, input: {} }]]]);
    writeFileSync(join(claude('cwd', []), ''), lines([['user', 'zebra']]).replace('"/work/app"', '{"a":1}'));
    const errors: string[] = [];
    expect(searchSessions('zebra', { onError: (m) => errors.push(m) }).map((h) => h.sessionId)).toEqual(['good']);
    expect(errors).toHaveLength(3);
  });

  it('is not slowed down by injected tags that never close', () => {
    claude('hostile', [['user', '<system-reminder>'.repeat(60_000)]]);
    const start = Date.now();
    updateIndex();
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it.skipIf(process.getuid?.() === 0)('skips a project folder it cannot read', () => {
    claude('open', [['user', 'x']]);
    claude('closed', [['user', 'x']], 1, 'private');
    const dir = join(home, '.claude/projects/private');
    chmodSync(dir, 0);
    try {
      expect(listStamps('claude').map((s) => s.id)).toEqual(['open']);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('builds an index of another version again, in a file only the user can read', () => {
    claude('one', [['user', 'about giraffes']]);
    updateIndex();
    const path = join(home, '.config', 'sessionport', 'search.db');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const db = new Database(path);
    db.exec('DROP TABLE session; CREATE TABLE session (old); PRAGMA user_version = 999');
    db.close();
    expect(updateIndex().indexed).toBe(1);
    expect(ids('giraffe')).toEqual(['one']);
  });

  it('does not duplicate rows when processes index at the same time', async () => {
    for (let i = 0; i < 30; i++) claude(`s${i}`, [['user', `giraffe number ${i}`], ['assistant', 'noted']]);
    const script = join(home, 'index.ts');
    writeFileSync(script, `import { updateIndex } from ${JSON.stringify(resolve('src/search.ts'))};\nupdateIndex();\n`);
    const run = () => promisify(execFile)(process.execPath, ['--import', 'tsx', script], { env: process.env });
    await Promise.all([run(), run(), run()]);

    const db = new Database(join(home, '.config', 'sessionport', 'search.db'), { readonly: true });
    const count = (table: string) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
    expect([count('session'), count('message')]).toEqual([30, 90]);
    db.close();
    expect(updateIndex().indexed).toBe(0);
  }, 20_000);
});

describe('session stamps', () => {
  it('claude: takes the project readSession takes', () => {
    const first = claude('same', [['user', 'giraffe']], 1, 'a');
    claude('same', [['user', 'okapi']], 1, 'b');
    writeFileSync(join(home, '.claude', 'projects', 'stray.txt'), '');
    const stamps = listStamps('claude');
    expect(stamps).toHaveLength(1);
    expect(stamps[0].stamp).toContain(first);
  });

  it('codex: follows the file and the name, and leaves out a session without a file', () => {
    codex('0199-codex', 'text', ['First', 'Second']);
    const [before, ...others] = listStamps('codex');
    expect(others).toEqual([]);
    expect(before.stamp).toMatch(/:Second$/);
    codex('0199-codex', 'text', ['First', 'Second', 'Third']);
    expect(listStamps('codex')[0].stamp).not.toBe(before.stamp);
    const day = join(home, '.codex', 'sessions', '2026', '01', '02');
    renameSync(join(day, 'rollout-0199-codex.jsonl'), join(day, 'other.jsonl'));
    expect(listStamps('codex')).toEqual([]);
  });

  it('opencode: sees a new or updated message when the session row stays the same', () => {
    const db = opencodeDb(createOpenCodeV2Fixture);
    const sessions = db.prepare('SELECT count(*) FROM session_v2').pluck().get();
    expect(updateIndex()).toEqual({ indexed: sessions, removed: 0, total: sessions });
    expect(updateIndex().indexed).toBe(0);

    db.prepare(
      `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
       VALUES ('new', 'ses_v2fixture', 'user', 99, 5, 5, '{"text":"about giraffes"}')`,
    ).run();
    expect(updateIndex().indexed).toBe(1);
    expect(ids('giraffe')).toEqual(['ses_v2fixture']);

    const later = Date.now() + 1000;
    db.prepare(`UPDATE session_message SET time_updated = ? WHERE id = 'msg_v2_003'`).run(later);
    expect(updateIndex().indexed).toBe(1);

    // Newer versions store the text of a message in rows of its own.
    db.exec('CREATE TABLE IF NOT EXISTS session_part (message_id, session_id, ordinal, time_updated, data)');
    updateIndex();
    db.prepare(`INSERT INTO session_part VALUES ('new', 'ses_v2fixture', 0, 6, '{}')`).run();
    expect(updateIndex().indexed).toBe(1);
    db.close();
  });

  it('opencode: sees changes in the older tables', () => {
    const db = opencodeDb(createOpenCodeFixture);
    expect(updateIndex().indexed).toBeGreaterThan(0);
    expect(updateIndex().indexed).toBe(0);
    db.prepare('UPDATE part SET time_updated = ? WHERE id = (SELECT min(id) FROM part)').run(Date.now() + 1000);
    expect(updateIndex().indexed).toBe(1);
    db.close();
  });
});
