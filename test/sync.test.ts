import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { pathToFileURL } from 'url';
import { gunzipSync, gzipSync } from 'zlib';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Bundle, checkBundle, decodeBundle, encodeBundle, hashBundle } from '../src/sync/bundle.js';
import { Sealer } from '../src/sync/crypto.js';
import { pull, push, status, type SyncOptions } from '../src/sync/index.js';
import { OpenCodeReader } from '../src/readers/opencode.js';
import { createOpenCodeV2Fixture } from './fixtures/gen-fixtures.js';

const ID = '11111111-2222-4333-8444-555555555555';
const CLAUDE = `claude/${ID}`;
const CODEX_ID = '019f988c-a53d-7fb3-ac51-2420d1339fe0';
const ROLLOUT = `.codex/sessions/2026/07/25/rollout-2026-07-25T10-13-02-${CODEX_ID}.jsonl`;

let base: string;
let remote: string;
let options: SyncOptions;
const env = { HOME: process.env.HOME, SESSIONPORT_PASSPHRASE: process.env.SESSIONPORT_PASSPHRASE };

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'sp-sync-'));
  remote = join(base, 'remote');
  for (const dir of ['remote', 'home.al', 'bob']) mkdirSync(join(base, dir));
  options = { endpoint: pathToFileURL(remote).href, onMessage: () => {} };
  delete process.env.SESSIONPORT_PASSPHRASE;
  use('home.al');
});
afterEach(() => {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

/** Another home directory stands in for another machine. */
function use(machine: string): void {
  process.env.HOME = join(base, machine);
}
const home = (path: string) => join(process.env.HOME!, path);
const slug = () => process.env.HOME!.replace(/[^a-zA-Z0-9]/g, '-');
const transcript = () => home(`.claude/projects/${slug()}-app/${ID}.jsonl`);
function put(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
const read = (path: string) => readFileSync(path, 'utf-8');

/** The same session, synced on both machines. */
async function shared(): Promise<void> {
  put(transcript(), 'one\n');
  await push(options);
  use('bob');
  await pull(options);
}

describe('push and pull', () => {
  it('restores Claude files byte for byte under another home, and only transfers changes', async () => {
    put(transcript(), 'one\r\n{"broken\n\xff');
    put(transcript().replace('.jsonl', '/subagents/agent-1.jsonl'), 'sub');
    put(home('.claude/projects/-opt-other/agent-abc.jsonl'), 'outside home');
    utimesSync(transcript(), 1_700_000_000, 1_700_000_000);
    const original = read(transcript());

    expect(await status(options)).toMatchObject({ synced: 0, toPush: ['claude/agent-abc', CLAUDE].sort().reverse() });
    expect((await push(options)).uploaded).toHaveLength(2);
    expect(await push(options)).toMatchObject({ uploaded: [], unchanged: 2 });
    expect(readdirSync(join(remote, 'objects'))).toHaveLength(2);

    use('bob');
    expect((await status(options)).toPull).toHaveLength(2);
    expect((await pull(options)).downloaded).toHaveLength(2);
    expect(read(transcript())).toBe(original);
    expect(read(transcript().replace('.jsonl', '/subagents/agent-1.jsonl'))).toBe('sub');
    expect(statSync(transcript()).mtimeMs).toBe(1_700_000_000_000);
    expect(existsSync(home('.claude/projects/-opt-other/agent-abc.jsonl'))).toBe(true);
    expect(await pull(options)).toMatchObject({ downloaded: [], unchanged: 2 });
    expect(await push(options)).toMatchObject({ uploaded: [], unchanged: 2 });

    appendFileSync(transcript(), 'two\n');
    expect((await push(options)).uploaded).toEqual([CLAUDE]);
    use('home.al');
    expect((await push(options)).behind).toEqual([CLAUDE]);
    expect((await pull(options)).downloaded).toEqual([CLAUDE]);
    expect(read(transcript())).toBe(original + 'two\n');
    expect(await status(options)).toMatchObject({ synced: 2, toPush: [], toPull: [], conflicts: [] });
  });

  it('restores a Codex rollout with its name, and moves it when it was archived', async () => {
    put(home(ROLLOUT), 'rollout');
    put(home('.codex/session_index.jsonl'), `{"id":"${CODEX_ID}","thread_name":"Old","updated_at":"2026-07-25T09:00:00Z"}\n{"id":"${CODEX_ID}","thread_name":"Named","updated_at":"2026-07-25T09:13:37Z"}\n`);
    await push(options);
    use('bob');
    put(home('.codex/session_index.jsonl'), 'damaged\n{"id":"other","updated_at":"2026-01-01T00:00:00Z"}');
    await pull(options);
    expect(read(home(ROLLOUT))).toBe('rollout');
    expect(read(home('.codex/session_index.jsonl')).split('\n')).toEqual([
      'damaged',
      '{"id":"other","updated_at":"2026-01-01T00:00:00Z"}',
      `{"id":"${CODEX_ID}","thread_name":"Named","updated_at":"2026-07-25T09:13:37Z"}`,
      '',
    ]);

    const archived = `.codex/archived_sessions/${ROLLOUT.split('/').pop()}`;
    unlinkSync(home(ROLLOUT));
    put(home(archived), 'rollout');
    await push(options);
    use('home.al');
    await pull(options);
    expect(existsSync(home(ROLLOUT))).toBe(false);
    expect(read(home(archived))).toBe('rollout');
  });

  it('restores a session deleted here, and keeps it on the remote', async () => {
    await shared();
    unlinkSync(transcript());
    await push(options);
    expect((await pull(options)).downloaded).toEqual([CLAUDE]);
    expect(read(transcript())).toBe('one\n');
  });
});

describe('conflicts', () => {
  async function diverge(): Promise<void> {
    await shared();
    appendFileSync(transcript(), 'bob\n');
    await push(options);
    use('home.al');
    appendFileSync(transcript(), 'al\n');
  }

  it('leaves a session alone that changed here, and backs it up when forced', async () => {
    await diverge();
    expect(await pull(options)).toMatchObject({ downloaded: [], conflicts: [CLAUDE] });
    expect(read(transcript())).toBe('one\nal\n');
    expect((await status(options)).conflicts).toEqual([CLAUDE]);

    const forced = await pull({ ...options, force: true });
    expect(forced).toMatchObject({ downloaded: [CLAUDE], conflicts: [] });
    expect(read(transcript())).toBe('one\nbob\n');
    expect(read(join(forced.backup!, CLAUDE, `~-app/${ID}.jsonl`))).toBe('one\nal\n');
    expect(await push(options)).toMatchObject({ conflicts: [] });
    expect(await status(options)).toMatchObject({ synced: 1, conflicts: [] });
  });

  it('stores both versions on push, until one side settles it', async () => {
    await diverge();
    expect(await push(options)).toMatchObject({ uploaded: [CLAUDE], conflicts: [CLAUDE] });
    expect(await push(options)).toMatchObject({ uploaded: [], conflicts: [CLAUDE] });
    expect(readdirSync(join(remote, 'objects'))).toHaveLength(3);
    use('bob');
    expect(await pull(options)).toMatchObject({ downloaded: [], conflicts: [CLAUDE] });

    use('home.al');
    expect(await push({ ...options, force: true })).toMatchObject({ uploaded: [CLAUDE], conflicts: [] });
    use('bob');
    expect(await pull(options)).toMatchObject({ downloaded: [CLAUDE], conflicts: [] });
    expect(read(transcript())).toBe('one\nal\n');
  });

  it('still reports a conflict when both machines settle it differently', async () => {
    await diverge();
    await push(options);
    await pull({ ...options, force: true });
    use('bob');
    await pull({ ...options, force: true });
    expect(read(transcript())).toBe('one\nal\n');
    await push(options);
    use('home.al');
    expect((await push(options)).conflicts).toEqual([CLAUDE]);
    expect(read(transcript())).toBe('one\nbob\n');
  });

  it('treats an unrelated local copy as a conflict, and an equal one as synced', async () => {
    put(transcript(), 'one\n');
    await push(options);
    use('bob');
    put(transcript(), 'something else\n');
    expect((await pull(options)).conflicts).toEqual([CLAUDE]);
    put(transcript(), 'one\n');
    expect(await pull(options)).toMatchObject({ unchanged: 1, conflicts: [] });
  });
});

describe('versions that must not get lost', () => {
  it('does not offer an untouched old version as a third candidate', async () => {
    mkdirSync(join(base, 'carol'));
    await shared();
    use('carol');
    await pull(options);
    for (const machine of ['home.al', 'carol']) {
      use(machine);
      appendFileSync(transcript(), machine);
      await push(options);
    }
    use('bob');
    expect(await push(options)).toMatchObject({ uploaded: [], conflicts: [CLAUDE] });
    expect(readdirSync(join(remote, 'objects'))).toHaveLength(3);
  });

  it('remembers what was restored when a pull is cut short', async () => {
    put(transcript(), 'one\n');
    put(home('.claude/projects/-opt-other/agent-abc.jsonl'), 'x');
    await push(options);
    use('bob');
    let calls = 0;
    const onProgress = () => {
      if (++calls === 2) {
        const [name] = readdirSync(home('.config/sessionport/sync'));
        expect(JSON.parse(read(home(`.config/sessionport/sync/${name}`))).sessions).toHaveLength(1);
      }
    };
    await pull({ ...options, onProgress });
    expect(calls).toBe(2);
  });

  it('keeps leftover files of a session whose transcript is gone', async () => {
    put(transcript(), 'one\n');
    const extra = transcript().replace('.jsonl', '/tool-results/a.txt');
    put(extra, 'old');
    await push(options);
    unlinkSync(transcript());
    writeFileSync(extra, 'newer');
    await pull(options);
    expect(read(transcript())).toBe('one\n');
    expect(read(extra)).toBe('newer');
  });
});

describe('OpenCode', () => {
  const db = () => home('.local/share/opencode/opencode.db');
  const SESSION = 'opencode/ses_v2fixture';
  function edit(sql: string): void {
    const handle = new Database(db());
    handle.exec(sql);
    handle.close();
  }
  function install(): void {
    mkdirSync(dirname(db()), { recursive: true });
    createOpenCodeV2Fixture(db());
    edit(`CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      type TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal))`);
  }

  it('moves the rows, maps the home directory and leaves run state behind', async () => {
    install();
    edit(`UPDATE session_v2 SET directory = '${home('app')}', path = 'sub', time_suspended = 5, permission = '[{"action":"allow"}]' WHERE id = 'ses_v2fixture';
      INSERT INTO session_part VALUES ('msg_v2_002', 'ses_v2fixture', 0, 'text', '{"type":"text","text":"é"}')`);
    const original = new OpenCodeReader(db()).readSession('ses_v2fixture');
    await push(options);

    use('bob');
    const messages: string[] = [];
    await pull({ ...options, onMessage: (m) => messages.push(m) });
    expect(messages.join()).toContain('start OpenCode once');
    install();
    edit('DELETE FROM session_v2; DELETE FROM session_message; DELETE FROM project');
    expect((await pull(options)).downloaded).toHaveLength(2);
    expect(existsSync(db() + '.sessionport-backup')).toBe(true);
    const restored = new OpenCodeReader(db()).readSession('ses_v2fixture');
    expect(restored.messages).toEqual(original.messages);
    expect(restored.cwd).toBe(home('app'));

    const handle = new Database(db());
    expect(handle.prepare(`SELECT path, time_suspended, permission FROM session_v2 WHERE id = 'ses_v2fixture'`).get()).toEqual({
      path: 'sub', time_suspended: null, permission: null,
    });
    expect(handle.prepare('SELECT count(*) FROM session_part').pluck().get()).toBe(1);
    expect(handle.prepare('SELECT worktree FROM project').pluck().get()).toBe('/home/user/project');
    handle.close();
    expect(await status(options)).toMatchObject({ synced: 2, toPush: [] });
    edit(`UPDATE session_v2 SET time_viewed = 9`);
    expect(await status(options)).toMatchObject({ synced: 2 });
  });

  it('updates in place, and reports a conflict on both sides changing', async () => {
    install();
    await push(options);
    use('bob');
    install();
    edit('DELETE FROM session_v2; DELETE FROM session_message');
    await pull(options);
    edit(`UPDATE session_v2 SET time_viewed = 7; DELETE FROM session_message WHERE id = 'msg_v2_003'`);
    expect((await push(options)).uploaded).toEqual([SESSION]);
    use('home.al');
    expect((await pull(options)).downloaded).toEqual([SESSION]);
    expect(new OpenCodeReader(db()).readSession('ses_v2fixture').messages).toHaveLength(2);

    edit(`UPDATE session_v2 SET title = 'al' WHERE id = 'ses_v2fixture'`);
    use('bob');
    edit(`UPDATE session_v2 SET title = 'bob' WHERE id = 'ses_v2fixture'`);
    await push(options);
    use('home.al');
    expect((await pull(options)).conflicts).toEqual([SESSION]);
  });

  it('does not lose what the local schema lacks: no ping-pong between versions', async () => {
    install();
    edit(`ALTER TABLE session_v2 ADD COLUMN future TEXT; UPDATE session_v2 SET future = 'x'`);
    await push(options);
    use('bob');
    install();
    edit('DELETE FROM session_v2; DELETE FROM session_message');
    await pull(options);
    expect(await status(options)).toMatchObject({ synced: 2, toPush: [], conflicts: [] });
  });

  it('uploads a restorable version when the remote was emptied after a restore', async () => {
    mkdirSync(join(base, 'carol'));
    const project = "DELETE FROM session_v2; DELETE FROM session_message; DELETE FROM project";
    mkdirSync(home('app'));
    install();
    edit(`UPDATE session_v2 SET directory = '${home('app')}'`);
    await push(options);
    use('bob');
    mkdirSync(home('app'));
    install();
    edit(project);
    await pull(options);
    for (const folder of ['objects', 'manifests']) rmSync(join(remote, folder), { recursive: true });
    expect((await push(options)).uploaded).toHaveLength(2);
    use('carol');
    install();
    edit(project);
    expect(await pull(options)).toMatchObject({ downloaded: { length: 2 }, failed: [] });
  });

  it('passes on that a list was cleared', async () => {
    const todo = `CREATE TABLE todo (session_id TEXT, content TEXT, position INTEGER); INSERT INTO todo VALUES ('ses_v2fixture', 'x', 0)`;
    install();
    edit(todo);
    await push(options);
    use('bob');
    install();
    edit(`${todo}; DELETE FROM todo; DELETE FROM session_v2; DELETE FROM session_message`);
    await pull(options);
    use('home.al');
    edit('DELETE FROM todo');
    await push(options);
    use('bob');
    expect((await pull(options)).downloaded).toEqual([SESSION]);
    const handle = new Database(db());
    expect(handle.prepare('SELECT count(*) FROM todo').pluck().get()).toBe(0);
    expect(handle.prepare(`SELECT count(*) FROM session_message WHERE session_id = 'ses_v2fixture'`).pluck().get()).toBe(3);
    handle.close();
  });

  it('refuses rows of another session and rolls back', async () => {
    install();
    const row = (table: string, value: object) => JSON.stringify({ table, row: value });
    const { OpenCodeRows } = await import('../src/sync/opencode.js');
    const rows = new OpenCodeRows(() => {});
    const bundle = (...lines: string[]): Bundle => ({
      tool: 'opencode', id: 'ses_evil', updatedAt: 1, files: [{ path: 'rows.jsonl', mtime: 1, data: Buffer.from(lines.join('\n')) }],
    });
    const session = row('session_v2', { id: 'ses_evil', project_id: 'proj-v2', slug: 's', directory: '/x', version: '1', time_created: 1, time_updated: 1 });
    expect(() => rows.restore(bundle(row('session_v2', { id: 'ses_v2fixture', title: 'x' })), undefined)).toThrow('unexpected row');
    expect(() => rows.restore(bundle(session, row('credential', { id: 'ses_evil' })), undefined)).toThrow('unexpected row');
    let message = '';
    try {
      rows.restore(bundle('\x1b]0;pwned\x07'), undefined);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe('the stored session is damaged');
    const stolen = row('session_message', { id: 'msg_v2_001', session_id: 'ses_evil', type: 'user', seq: 1, time_created: 1, time_updated: 1, data: '{}' });
    expect(() => rows.restore(bundle(session, stolen), undefined)).toThrow(/UNIQUE/);
    expect(rows.pack('ses_evil')).toBeUndefined();
    rows.close();
  });
});

describe('encryption', () => {
  it('hides the content, and writes nothing with a wrong or missing passphrase', async () => {
    process.env.SESSIONPORT_PASSPHRASE = 'right';
    put(transcript(), 'secret text\n');
    await push({ ...options, encrypt: true });
    for (const folder of ['objects', 'manifests']) {
      for (const name of readdirSync(join(remote, folder))) {
        const data = readFileSync(join(remote, folder, name));
        expect(data.toString('latin1')).toMatch(/^SPSYNC\x01/);
        expect(data.includes(ID)).toBe(false);
      }
    }

    use('bob');
    process.env.SESSIONPORT_PASSPHRASE = 'wrong';
    await expect(pull(options)).rejects.toThrow('wrong SESSIONPORT_PASSPHRASE');
    put(home(ROLLOUT), 'x');
    await expect(push(options)).rejects.toThrow('wrong SESSIONPORT_PASSPHRASE');
    delete process.env.SESSIONPORT_PASSPHRASE;
    await expect(push(options)).rejects.toThrow('This endpoint is encrypted');
    await expect(pull({ ...options, encrypt: true })).rejects.toThrow('set SESSIONPORT_PASSPHRASE');
    expect(existsSync(home('.claude'))).toBe(false);
    expect(readdirSync(join(remote, 'objects'))).toHaveLength(1);

    process.env.SESSIONPORT_PASSPHRASE = 'right';
    await pull(options);
    expect(read(transcript())).toBe('secret text\n');
  });

  it('refuses unencrypted data when a passphrase is set', async () => {
    put(transcript(), 'x');
    await push(options);
    process.env.SESSIONPORT_PASSPHRASE = 'right';
    await expect(pull(options)).rejects.toThrow('is not encrypted');
  });

  it('detects changed bytes, swapped names and truncation, and never repeats salt or nonce', () => {
    const sealer = new Sealer('p');
    const a = sealer.seal('objects/a', Buffer.from('hello'));
    const b = sealer.seal('objects/a', Buffer.from('hello'));
    expect(a.subarray(23, 51)).not.toEqual(b.subarray(23, 51));
    expect(sealer.open('objects/a', a).toString()).toBe('hello');
    expect(() => sealer.open('objects/b', a)).toThrow('Cannot decrypt');
    for (const at of [10, 30, 45, 55, a.length - 1]) {
      const changed = Buffer.from(a);
      changed[at] ^= 1;
      expect(() => sealer.open('objects/a', changed), String(at)).toThrow('Cannot decrypt');
    }
    expect(() => sealer.open('objects/a', a.subarray(0, 60))).toThrow('truncated');
    const next = Buffer.from(a);
    next[6] = 2;
    expect(() => sealer.open('objects/a', next)).toThrow('Update sessionport');
  });
});

describe('untrusted remote', () => {
  const claude = (path: string, id = ID): Bundle => ({ tool: 'claude', id, updatedAt: 1, files: [{ path, mtime: 1, data: Buffer.from('x') }] });

  it.each([
    `../${ID}.jsonl`, `/etc/${ID}.jsonl`, `a/../${ID}.jsonl`, `a/${ID}/../../../x`, `a/other.jsonl`, `a/${ID}/`, `a/${ID}\\..\\x/y`,
    `a/${ID}//x`, `${ID}.jsonl`, 'settings.json', `a b/${ID}.jsonl`,
  ])('refuses the Claude path %s', (path) => {
    expect(() => checkBundle(claude(path))).toThrow('unexpected file path');
  });

  it('refuses bad ids and Codex paths', () => {
    for (const id of ['memory', 'todos', '..', '../x', 'a/b', '-rf', '', 'a\nb']) expect(() => checkBundle(claude(`a/${id}.jsonl`, id))).toThrow('session id');
    for (const path of ['config.toml', 'auth.json', ROLLOUT.slice(7).replace('2026/07', '../..'), ROLLOUT.slice(7).replace(CODEX_ID, 'other')]) {
      expect(() => checkBundle({ ...claude(path, CODEX_ID), tool: 'codex' })).toThrow('unexpected file path');
    }
  });

  it('refuses a session without its transcript', () => {
    expect(() => checkBundle(claude(`a/${ID}/tool-results/x`))).toThrow('no transcript');
    expect(() => checkBundle({ ...claude('session_index.jsonl', CODEX_ID), tool: 'codex' })).toThrow('no transcript');
  });

  it('does not write through symlinks', async () => {
    put(transcript(), 'x');
    await push(options);
    use('bob');
    const outside = join(base, 'outside');
    mkdirSync(outside);
    mkdirSync(home('.claude/projects'), { recursive: true });
    symlinkSync(outside, dirname(transcript()));
    const result = await pull(options);
    expect(result.failed).toMatchObject([{ session: CLAUDE, reason: expect.stringContaining('not a regular folder') }]);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a replaced object and a forged manifest', async () => {
    put(transcript(), 'x');
    await push(options);
    const [object] = readdirSync(join(remote, 'objects'));
    writeFileSync(join(remote, 'objects', object), await encodeBundle(claude(`~-app/${ID}.jsonl`)).then(gunzipSync).then((b) => gzipSync(b.toString().replace(/x$/, 'y'))));
    use('bob');
    expect((await pull(options)).failed[0].reason).toContain('does not match the manifest');
    expect(existsSync(transcript())).toBe(false);

    const manifest = join(remote, 'manifests', readdirSync(join(remote, 'manifests'))[0]);
    writeFileSync(manifest, read(manifest).replace(ID, '../../evil'));
    await expect(pull(options)).rejects.toThrow('not a valid sync manifest');
  });

  it('round-trips a bundle and rejects a damaged one', async () => {
    const bundle = claude(`a/${ID}.jsonl`);
    const data = await encodeBundle(bundle);
    expect(hashBundle(await decodeBundle(data))).toBe(hashBundle(bundle));
    await expect(decodeBundle(data.subarray(0, 20))).rejects.toThrow('damaged');
    await expect(decodeBundle(gzipSync('{}'))).rejects.toThrow('damaged');
  });
});
