import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import { describe, expect, it } from 'vitest';
import { type Bundle, checkBundle, decodeBundle, encodeBundle, hashBundle } from '../src/sync/bundle.js';
import { Sealer } from '../src/sync/crypto.js';
import { pull, push, status } from '../src/sync/index.js';
import { ID, CLAUDE, CODEX_ID, ROLLOUT, base, remote, options, use, home, transcript, put, read, shared } from './sync-setup.js';

describe('push and pull', () => {
  it('restores Claude files byte for byte under another home, and only transfers changes', async () => {
    put(transcript(), 'one\r\n{"broken\n\xff');
    put(transcript().replace('.jsonl', '/subagents/agent-1.jsonl'), 'sub');
    put(home('.claude/projects/-opt-other/agent-abc.jsonl'), 'outside home');
    utimesSync(transcript(), 1_700_000_000, 1_700_000_000);
    const original = read(transcript());

    const before = await status(options);
    expect(before.synced).toBe(0);
    // Folder listing order depends on the filesystem.
    expect(before.toPush.sort()).toEqual([CLAUDE, 'claude/agent-abc']);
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
