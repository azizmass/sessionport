import { existsSync, mkdirSync, rmSync } from 'fs';
import { dirname, join } from 'path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { type Bundle } from '../src/sync/bundle.js';
import { pull, push, status } from '../src/sync/index.js';
import { OpenCodeReader } from '../src/readers/opencode.js';
import { createOpenCodeV2Fixture } from './fixtures/gen-fixtures.js';
import { base, remote, options, use, home, slug } from './sync-setup.js';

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
