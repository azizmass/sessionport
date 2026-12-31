import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { request } from 'http';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DeleteResult, ExportResult, HubState, ImportOutcome, Preview, RestoreResult, SessionPage } from '../src/hub/types.js';
import { createOpenCodeV2Fixture } from './fixtures/gen-fixtures.js';

const REPO = resolve(import.meta.dirname, '..');

/** The real command in its own process and home, as its workers are processes of the same kind. */
class RunningHub {
  output = '';
  private constructor(private child: ChildProcess, private exited: Promise<number | null>) {}
  base = '';
  token = '';
  cookie = '';

  static async start(home: string, ...args: string[]): Promise<RunningHub> {
    const child = spawn(process.execPath, ['--import', 'tsx', join(REPO, 'src/cli/index.ts'), 'hub', '--port', '0', ...args], {
      cwd: REPO, env: { ...process.env, HOME: home },
    });
    const hub = new RunningHub(child, new Promise((done) => child.once('exit', done)));
    const url = await new Promise<URL>((found, fail) => {
      const read = (data: Buffer) => {
        hub.output += data;
        const line = /Session hub: (\S+)/.exec(hub.output);
        if (line) found(new URL(line[1]));
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      void hub.exited.then(() => fail(new Error(hub.output)));
    });
    hub.base = url.origin;
    hub.token = url.searchParams.get('token')!;
    const login = await fetch(url, { redirect: 'manual' });
    hub.cookie = login.headers.get('set-cookie')!.split(';')[0];
    return hub;
  }

  async stop(): Promise<number | null> {
    this.child.kill('SIGINT');
    return this.exited;
  }

  get(path: string, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(this.base + path, { headers: { cookie: this.cookie, ...headers } });
  }

  post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(this.base + path, {
      method: 'POST',
      headers: { cookie: this.cookie, 'content-type': 'application/json', 'x-hub-token': this.token, ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  async json<T>(answer: Promise<Response>): Promise<T> {
    const res = await answer;
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    return res.json() as Promise<T>;
  }

  list = (query = '') => this.json<SessionPage>(this.get(`/api/sessions?${query}`));

  async indexed(): Promise<HubState> {
    for (;;) {
      const state = await this.json<HubState>(this.get('/api/state'));
      if (!state.index.running) return state;
      await new Promise((done) => setTimeout(done, 50));
    }
  }

  /** fetch() does not let a caller set these headers. */
  status(headers: Record<string, string>, path = '/api/state', method = 'GET'): Promise<number> {
    return new Promise((done, fail) => {
      const { hostname, port } = new URL(this.base);
      request({ hostname, port, path, method, headers: { cookie: this.cookie, ...headers } }, (res) => {
        res.resume();
        done(res.statusCode!);
      }).on('error', fail).end();
    });
  }
}

const homes: string[] = [];
const hubs: RunningHub[] = [];

function fixtureHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'sp-hub-'));
  homes.push(home);
  cpSync(join(REPO, 'test/fixtures/claude-projects'), join(home, '.claude', 'projects'), { recursive: true });
  const db = join(home, '.local', 'share', 'opencode', 'opencode.db');
  mkdirSync(dirname(db), { recursive: true });
  createOpenCodeV2Fixture(db);
  const id = '019aaaaa-0000-7000-8000-000000000001';
  const day = join(home, '.codex', 'sessions', '2026', '01', '02');
  mkdirSync(day, { recursive: true });
  cpSync(join(REPO, 'test/fixtures/codex-test.jsonl'), join(day, `rollout-2026-01-02T03-04-05-${id}.jsonl`));
  writeFileSync(join(home, '.codex', 'session_index.jsonl'), JSON.stringify({ id, thread_name: 'Codex one', updated_at: '2026-01-02T03:04:05Z' }) + '\n');
  return home;
}

async function start(...args: string[]): Promise<{ hub: RunningHub; home: string }> {
  const home = fixtureHome();
  const hub = await RunningHub.start(home, ...args);
  hubs.push(hub);
  return { hub, home };
}

afterAll(async () => {
  await Promise.all(hubs.map((hub) => hub.stop()));
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

describe.concurrent('hub', () => {
  it('lists, filters, searches, previews and exports without changing anything', async () => {
    const { hub, home } = await start();
    const state = await hub.indexed();
    expect(state.tools.map((t) => t.name).sort()).toEqual(['claude', 'codex', 'opencode']);
    expect(state.allowWrite).toBe(false);
    expect(state.index.errors).toEqual([]);

    const all = await hub.list();
    expect(all.items).toHaveLength(all.total);
    expect(all.items.map((s) => s.updatedAt)).toEqual(all.items.map((s) => s.updatedAt).sort((a, b) => b - a));
    const second = await hub.list('limit=1&offset=1');
    expect([second.total, second.items]).toEqual([all.total, [all.items[1]]]);

    const v2 = all.items.find((s) => s.id === 'ses_v2fixture')!;
    expect(v2.agents).toContain('build');
    expect((await hub.list('tool=opencode&agent=build&model=glm-5.2')).items.map((s) => s.id)).toContain('ses_v2fixture');
    expect((await hub.list(`from=${v2.updatedAt}&to=${v2.updatedAt}`)).items.map((s) => s.id)).toContain('ses_v2fixture');
    expect((await hub.list('to=5')).total).toBe(0);
    expect((await hub.get('/api/sessions?from=x')).status).toBe(400);

    const found = await hub.list('q=authentication&tool=claude');
    expect(found.items.length).toBeGreaterThan(0);
    expect(found.items.every((s) => s.tool === 'claude' && s.snippet)).toBe(true);

    const preview = await hub.json<Preview>(hub.get('/api/preview?tool=claude&id=claude-test'));
    expect(preview.blocks[0]).toEqual(['h1', [preview.title]]);

    const one = await hub.json<ExportResult>(hub.post('/api/export', { sessions: [{ tool: 'claude', id: 'claude-test' }], to: 'json' }));
    const file = await hub.get(one.url);
    expect(file.headers.get('content-disposition')).toBe('attachment; filename="claude_claude-test.session.json"');
    expect((await file.json() as { id: string }).id).toBeTruthy();
    expect((await hub.get(one.url)).status).toBe(404);

    const sessions = all.items.map(({ tool, id }) => ({ tool, id }));
    const many = await hub.json<ExportResult>(hub.post('/api/export', { sessions, to: 'claude' }));
    expect(many).toMatchObject({ exported: sessions.length, failed: [] });
    const tar = join(home, 'all.tar');
    writeFileSync(tar, Buffer.from(await (await hub.get(many.url)).arrayBuffer()));
    const names = execFileSync('tar', ['-tf', tar]).toString().trim().split('\n');
    expect(new Set(names).size).toBe(sessions.length);
    expect(names).toContain('claude_claude-test_to_claude.seed.md');

    for (const [path, body] of [
      ['import', { tool: 'claude', id: 'claude-test', target: 'codex' }],
      ['delete', { sessions: [{ tool: 'claude', id: 'claude-test' }], confirm: 1 }],
      ['restore', { trash: ['x'] }],
      ['tags', { tool: 'claude', id: 'claude-test', add: ['x'] }],
    ] as const) {
      expect((await hub.post(`/api/${path}`, body)).status).toBe(403);
    }
    expect(existsSync(join(home, '.claude/projects/test-project/claude-test.jsonl'))).toBe(true);
    expect(readdirSync(join(home, '.config/sessionport'))).toEqual(expect.not.arrayContaining(['trash', 'tags.db']));
  }, 30_000);

  it('refuses requests that do not come from its own page', async () => {
    const { hub } = await start('--allow-write');
    const { port } = new URL(hub.base);
    const page = await hub.get('/');
    expect(page.headers.get('content-security-policy')).toMatch(/^default-src 'none'; script-src 'sha256-/);
    expect(await page.text()).toContain(hub.token);

    expect(await hub.status({ cookie: '' })).toBe(401);
    expect(await hub.status({ cookie: '' }, '/')).toBe(401);
    expect(await hub.status({ cookie: '' }, '/?token=wrong')).toBe(401);
    expect(await hub.status({ cookie: hub.cookie.slice(0, -1) })).toBe(401);
    expect(await hub.status({ cookie: '', authorization: `Bearer ${hub.token}` })).toBe(200);
    expect(await hub.status({ host: `evil.example:${port}` })).toBe(403);
    expect(await hub.status({ host: `192.168.1.5:${port}` })).toBe(403);
    expect(await hub.status({ host: `localhost:${port}` })).toBe(200);
    expect(await hub.status({ host: '/' })).toBe(400);
    expect(await hub.status({}, '/api/state', 'DELETE')).toBe(405);

    await hub.indexed();
    const body = { tool: 'claude', id: 'claude-test', add: ['x'] };
    expect((await hub.post('/api/tags', body, { origin: 'http://evil.example' })).status).toBe(403);
    expect((await hub.post('/api/tags', body, { origin: 'null' })).status).toBe(403);
    expect((await hub.post('/api/tags', body, { 'x-hub-token': 'wrong' })).status).toBe(403);
    expect((await hub.post('/api/tags', body, { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await hub.post('/api/tags', '{')).status).toBe(400);
    expect((await hub.post('/api/tags', `"${'x'.repeat(2_100_000)}"`).catch(() => ({ status: 413 }))).status).toBe(413);
    for (const id of ['../test-project/claude-test', '', '__proto__']) {
      expect((await hub.get(`/api/preview?tool=claude&id=${encodeURIComponent(id)}`)).status).toBe(404);
    }
    expect((await hub.post('/api/constructor', {})).status).toBe(404);
    expect((await hub.post('/api/tags', body, { origin: hub.base })).status).toBe(200);
  }, 30_000);

  it('imports, tags, deletes and restores when allowed', async () => {
    const { hub, home } = await start('--allow-write');
    await hub.indexed();
    const ref = { tool: 'claude', id: 'claude-test' };

    const outcome = await hub.json<ImportOutcome>(hub.post('/api/import', { ...ref, target: 'codex' }));
    expect(outcome.command).toContain(`codex resume ${outcome.sessionId}`);
    expect(existsSync(join(home, '.config/sessionport/run.db'))).toBe(true);
    await hub.indexed();
    expect((await hub.list('tool=codex')).items.map((s) => s.id)).toContain(outcome.sessionId);
    expect((await hub.post('/api/import', { ...ref, target: 'nope' })).status).toBe(400);

    expect(await hub.json(hub.post('/api/tags', { ...ref, add: ['Bug Fix', 'sql'], remove: [] }))).toEqual({ tags: ['bug-fix', 'sql'] });
    expect((await hub.indexed()).tags).toEqual([{ name: 'bug-fix', count: 1 }, { name: 'sql', count: 1 }]);
    expect((await hub.list('tag=sql')).items.map((s) => s.id)).toEqual(['claude-test']);
    expect((await hub.post('/api/tags', { ...ref, add: ['!'] })).status).toBe(400);

    const sessions = [ref, { tool: 'codex', id: outcome.sessionId! }, { tool: 'opencode', id: 'ses_v2fixture' }];
    expect((await hub.post('/api/delete', { sessions })).status).toBe(400);
    const gone = await hub.json<DeleteResult>(hub.post('/api/delete', { sessions, confirm: 3 }));
    expect(gone.failed).toEqual([]);
    expect(gone.trashDir).toBe(join(home, '.config/sessionport/trash'));
    expect(readdirSync(gone.trashDir).sort()).toEqual(gone.deleted.map((d) => d.trash).sort());
    const left = (await hub.list('limit=200')).items.map((s) => s.id);
    for (const { id } of sessions) expect(left).not.toContain(id);
    await hub.indexed();
    expect((await hub.list('limit=200')).items.map((s) => s.id)).toEqual(left);

    const back = await hub.json<RestoreResult>(hub.post('/api/restore', { trash: [...gone.deleted.map((d) => d.trash), '../x'] }));
    expect(back.restored).toHaveLength(3);
    expect(back.failed).toHaveLength(1);
    await hub.indexed();
    expect((await hub.list('tag=sql')).items.map((s) => s.id)).toEqual(['claude-test']);
    expect((await hub.list('limit=200')).total).toBe(left.length + 3);

    expect(await hub.stop()).toBe(0);
  }, 30_000);
});
