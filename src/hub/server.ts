import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { createReadStream, mkdtempSync, rmSync, statSync } from 'fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { BlockList, isIP, type AddressInfo } from 'net';
import { hostname, tmpdir } from 'os';
import { join } from 'path';
import { normalizeTag, sessionKey } from '../tags/store.js';
import { importerNames, rendererNames, sourceNames } from '../tools.js';
import type { Catalog, Progress, SearchMatch } from './jobs.js';
import { renderHubPage, SCRIPT_HASH, STYLE_HASH } from './page.js';
import { Runner } from './runner.js';
import { deletableTools } from './trash.js';
import type {
  DeleteResult, ExportResult, HubSession, HubState, ImportOutcome, ListedSession, RestoreResult, SessionPage, SessionRef,
  TagResult,
} from './types.js';

export interface HubOptions {
  host?: string;
  port?: number;
  allowWrite?: boolean;
}

export interface Hub {
  /** Opens the hub in a browser. Holds the access token, so it is as secret as the sessions are. */
  url: string;
  /** Works once. For places where others could read it, such as a process list. */
  singleUseUrl(): string;
  close(): Promise<void>;
}

const MAX_BODY = 2_000_000;
const MAX_PAGE = 200;
/** The list is brought up to date when someone looks at it and it is older than this. */
const STALE_MS = 20_000;
const DOWNLOAD_MS = 10 * 60_000;

const HEADERS = {
  'Content-Security-Policy':
    `default-src 'none'; script-src ${SCRIPT_HASH}; style-src ${STYLE_HASH}; connect-src 'self'; ` +
    `base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8);
loopback.addAddress('::1', 'ipv6');

export function isLoopback(host: string): boolean {
  const version = isIP(host);
  return version ? loopback.check(host, version === 6 ? 'ipv6' : 'ipv4') : host === 'localhost';
}

const secret = (): string => randomBytes(32).toString('base64url');
const digest = (text: string): Buffer => createHash('sha256').update(text).digest();
const same = (given: string | undefined, expected: string): boolean =>
  given !== undefined && timingSafeEqual(digest(given), digest(expected));

const keyOf = (ref: SessionRef): string => sessionKey(ref.tool, ref.id);
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function startHub({ host = '127.0.0.1', port = 0, allowWrite = false }: HubOptions = {}): Promise<Hub> {
  const token = secret();
  const singleUse = new Set<string>();
  const local = isLoopback(host);
  // Separate, so that indexing or a large export does not hold up a search or a preview.
  const scanner = new Runner();
  const reader = new Runner();
  const exporter = new Runner();
  const downloads = new Map<string, { path: string; name: string }>();
  const downloadDir = mkdtempSync(join(tmpdir(), 'sessionport-hub-'));

  let sessions = new Map<string, HubSession>();
  let tags = new Map<string, string[]>();
  let fingerprint = '';
  let revision = 0;
  let scan = { running: false, done: 0, total: 0, errors: [] as string[] };
  let scannedAt = 0;
  let scans = 0;
  let scanAgain = false;
  /** Deleted sessions, with the number of the scan running at the time: its news may still name them. */
  const deleted = new Map<string, number>();
  let lastSearch: { query: string; revision: number; matches: SearchMatch[] } | undefined;

  function setCatalog(next: HubSession[], nextTags = tags): void {
    sessions = new Map(next.filter((s) => !deleted.has(keyOf(s))).map((s) => [keyOf(s), s]));
    tags = nextTags;
    const now = createHash('sha256').update(JSON.stringify([[...sessions], [...tags]])).digest('hex');
    if (now !== fingerprint) revision++;
    fingerprint = now;
  }

  async function startScan(): Promise<void> {
    if (scan.running) {
      scanAgain = true;
      return;
    }
    const number = ++scans;
    scan = { running: true, done: 0, total: 0, errors: scan.errors };
    let { errors } = scan;
    /** Sessions a tool lists that may not be in the index yet. */
    const listed: HubSession[] = [];
    const show = (catalog: Catalog) => setCatalog([...listed, ...catalog.sessions], new Map(catalog.tags));
    let refreshing = false;
    try {
      const before = await scanner.run('catalog', {});
      show(before);
      // The first index takes a while. Until then, show what the tools themselves list.
      const indexed = new Set(before.sessions.map((s) => s.tool));
      for (const tool of sourceNames().filter((name) => !indexed.has(name))) {
        // An error here is met again, and reported, when the tool is indexed.
        listed.push(...(await scanner.run('list', { tool }).catch(() => [])));
        show(before);
      }
      ({ errors } = await scanner.run('scan', {}, {
        onNews: ({ done, total }: Progress) => {
          Object.assign(scan, { done, total });
          if (refreshing) return;
          refreshing = true;
          reader
            .run('catalog', {})
            .then((catalog) => {
              if (scan.running && scans === number) show(catalog);
            }, () => {})
            .finally(() => (refreshing = false));
        },
      }));
      listed.length = 0;
      show(await scanner.run('catalog', {}));
      for (const [key, since] of deleted) if (since < number) deleted.delete(key);
    } catch (err) {
      errors = [`Indexing stopped: ${messageOf(err)}`];
    }
    scan = { ...scan, running: false, errors };
    scannedAt = Date.now();
    if (scanAgain) {
      scanAgain = false;
      void startScan();
    }
  }

  function state(): HubState {
    if (!scan.running && Date.now() - scannedAt > STALE_MS) void startScan();
    const count = (names: (s: HubSession) => string[]): HubState['tools'] => {
      const counts = new Map<string, number>();
      for (const s of sessions.values()) for (const name of names(s)) counts.set(name, (counts.get(name) ?? 0) + 1);
      return [...counts].map(([name, n]) => ({ name, count: n })).sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));
    };
    return {
      allowWrite,
      revision,
      tools: count((s) => [s.tool]),
      models: count((s) => s.models),
      agents: count((s) => s.agents),
      tags: count((s) => tags.get(keyOf(s)) ?? []),
      formats: rendererNames(),
      importers: importerNames(),
      deletable: deletableTools(),
      index: scan,
    };
  }

  async function list(params: URLSearchParams, signal: AbortSignal): Promise<SessionPage> {
    const number = (name: string, fallback: number): number => {
      const text = params.get(name);
      if (!text) return fallback;
      const value = Number(text);
      if (!Number.isFinite(value)) throw new HttpError(400, `"${name}" is not a number`);
      return value;
    };
    const wanted = (name: string, values: (s: HubSession) => string[]) => {
      const value = params.get(name);
      return (s: HubSession) => !value || values(s).includes(value);
    };
    const from = number('from', -Infinity);
    const to = number('to', Infinity);
    const offset = Math.max(0, Math.trunc(number('offset', 0)));
    const limit = Math.min(MAX_PAGE, Math.max(1, Math.trunc(number('limit', 50))));
    const filters = [
      wanted('tool', (s) => [s.tool]),
      wanted('model', (s) => s.models),
      wanted('agent', (s) => s.agents),
      wanted('tag', (s) => tags.get(keyOf(s)) ?? []),
      (s: HubSession) => s.updatedAt >= from && s.updatedAt <= to,
    ];

    const query = params.get('q')?.trim();
    let found: { session: HubSession; snippet?: string }[];
    if (query) {
      if (query.length > 1000) throw new HttpError(400, 'The search text is too long');
      if (lastSearch?.query !== query || lastSearch.revision !== revision) {
        const at = revision;
        lastSearch = { query, revision: at, matches: await reader.run('search', { query }, { signal }) };
      }
      found = lastSearch.matches.flatMap((match) => {
        const session = sessions.get(keyOf(match));
        return session ? [{ session, snippet: match.snippet }] : [];
      });
    } else {
      found = [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt).map((session) => ({ session }));
    }
    found = found.filter(({ session }) => filters.every((matches) => matches(session)));
    return {
      revision,
      total: found.length,
      items: found
        .slice(offset, offset + limit)
        .map(({ session, snippet }): ListedSession => ({ ...session, tags: tags.get(keyOf(session)) ?? [], snippet })),
    };
  }

  /** Only sessions the readers listed exist for the hub, so an id from a request never becomes a path. */
  function known(tool: unknown, id: unknown): SessionRef {
    const session = typeof tool === 'string' && typeof id === 'string' && sessions.get(sessionKey(tool, id));
    if (!session) throw new HttpError(404, 'No such session');
    return { tool: session.tool, id: session.id };
  }

  function knownAll(value: unknown): SessionRef[] {
    if (!Array.isArray(value) || !value.length) throw new HttpError(400, '"sessions" must be a list of sessions');
    const refs = value.map((ref) => known(ref?.tool, ref?.id));
    return [...new Map(refs.map((ref) => [keyOf(ref), ref])).values()];
  }

  function strings(value: unknown, name: string): string[] {
    if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
      throw new HttpError(400, `"${name}" must be a list of strings`);
    }
    return value;
  }

  type Handler = (body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;

  const writes: Record<string, Handler> = {
    async '/api/import'(body): Promise<ImportOutcome> {
      const { target, mode = 'as-is' } = body;
      if (typeof target !== 'string' || !importerNames().includes(target)) throw new HttpError(400, 'Unknown import target');
      if (mode !== 'as-is' && mode !== 'compacted') throw new HttpError(400, 'Unknown mode');
      const outcome = await reader.run('import', { ...known(body.tool, body.id), target, mode });
      void startScan();
      return outcome;
    },
    async '/api/delete'(body): Promise<DeleteResult> {
      const refs = knownAll(body.sessions);
      if (body.confirm !== refs.length) throw new HttpError(400, `Not confirmed: "confirm" must be ${refs.length}`);
      const result = await reader.run('delete', { sessions: refs });
      for (const ref of result.deleted) deleted.set(keyOf(ref), scans);
      setCatalog([...sessions.values()]);
      void startScan();
      return result;
    },
    async '/api/restore'(body): Promise<RestoreResult> {
      const result = await reader.run('restore', { trash: strings(body.trash, 'trash') });
      for (const ref of result.restored) deleted.delete(keyOf(ref));
      void startScan();
      return result;
    },
    async '/api/tags'(body): Promise<TagResult> {
      const ref = known(body.tool, body.id);
      const change = { add: strings(body.add ?? [], 'add'), remove: strings(body.remove ?? [], 'remove') };
      const invalid = [...change.add, ...change.remove].find((tag) => !normalizeTag(tag));
      if (invalid !== undefined) throw new HttpError(400, `Not a valid tag: ${invalid}`);
      const result = await reader.run('tags', { ...ref, ...change });
      setCatalog([...sessions.values()], new Map(tags).set(keyOf(ref), result.tags));
      // A scan that read the tags before this change must not have the last word.
      if (scan.running) scanAgain = true;
      return result;
    },
  };

  const posts: Record<string, Handler> = {
    async '/api/export'(body, signal): Promise<ExportResult> {
      const refs = knownAll(body.sessions);
      const { to } = body;
      if (typeof to !== 'string' || !rendererNames().includes(to)) throw new HttpError(400, 'Unknown export format');
      const id = secret();
      const path = join(downloadDir, id);
      let result;
      try {
        result = await exporter.run('export', { sessions: refs, to, path }, { signal });
      } catch (err) {
        rmSync(path, { force: true });
        throw err;
      }
      downloads.set(id, { path, name: result.name });
      setTimeout(() => {
        if (downloads.delete(id)) rmSync(path, { force: true });
      }, DOWNLOAD_MS).unref();
      return { url: `/api/download/${id}`, ...result };
    },
  };

  function download(id: string, res: ServerResponse): void {
    const file = downloads.get(id);
    if (!file) throw new HttpError(404, 'This download has expired. Export again.');
    downloads.delete(id);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': statSync(file.path).size,
      // The name is built from [\w.-] only.
      'Content-Disposition': `attachment; filename="${file.name}"`,
    });
    createReadStream(file.path)
      .on('error', () => res.destroy())
      .pipe(res)
      .on('close', () => rmSync(file.path, { force: true }));
  }

  function hostAllowed(name: string): boolean {
    if (isLoopback(name)) return true;
    // A page whose domain is made to point here still sends that domain, never an address.
    return !local && (isIP(name) > 0 || name === host.toLowerCase() || name === hostname().toLowerCase());
  }

  async function handle(req: IncomingMessage, res: ServerResponse, cookie: string): Promise<void> {
    for (const [name, value] of Object.entries(HEADERS)) res.setHeader(name, value);

    const hostHeader = req.headers.host ?? '';
    if (!URL.canParse(`http://${hostHeader}`)) throw new HttpError(400, 'Bad Host header');
    const origin = new URL(`http://${hostHeader}`);
    if (!hostAllowed(origin.hostname.replace(/^\[|\]$/g, ''))) throw new HttpError(403, 'This host name is not allowed');
    if (!URL.canParse(req.url ?? '', origin)) throw new HttpError(400, 'Bad address');
    const url = new URL(req.url ?? '', origin);

    const given = url.pathname === '/' ? url.searchParams.get('token') : null;
    if (given !== null) {
      if (!singleUse.delete(given) && !same(given, token)) throw new HttpError(401, 'This link is not valid any more');
      res.setHeader('Set-Cookie', `${cookie}=${token}; Path=/; HttpOnly; SameSite=Strict`);
      res.writeHead(303, { Location: '/' }).end();
      return;
    }
    const cookies = (req.headers.cookie ?? '').split(/; */).filter((c) => c.startsWith(`${cookie}=`));
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!same(bearer, token) && !cookies.some((c) => same(c.slice(cookie.length + 1), token))) {
      throw new HttpError(401, 'Open the link that `sessionport hub` printed when it started');
    }

    const aborted = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) aborted.abort();
    });
    const reply = (body: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
    };

    if (req.method === 'GET') {
      if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(renderHubPage(token));
      } else if (url.pathname === '/api/state') reply(state());
      else if (url.pathname === '/api/sessions') reply(await list(url.searchParams, aborted.signal));
      else if (url.pathname === '/api/preview') {
        const ref = known(url.searchParams.get('tool'), url.searchParams.get('id'));
        reply(await reader.run('preview', ref, { signal: aborted.signal }));
      } else if (url.pathname.startsWith('/api/download/')) download(url.pathname.slice('/api/download/'.length), res);
      else throw new HttpError(404, 'Not found');
      return;
    }

    if (req.method !== 'POST') throw new HttpError(405, 'Use GET or POST');
    if (req.headers.origin !== undefined && req.headers.origin !== origin.origin) {
      throw new HttpError(403, 'Requests from other sites are not allowed');
    }
    if (!same(req.headers['x-hub-token']?.toString(), token)) throw new HttpError(403, 'The X-Hub-Token header is missing or wrong');
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON');
    const write = Object.hasOwn(writes, url.pathname);
    if (!write && !Object.hasOwn(posts, url.pathname)) throw new HttpError(404, 'Not found');
    if (write && !allowWrite) throw new HttpError(403, 'The hub is read-only. Start it with --allow-write.');
    const body = await readBody(req);
    reply(await (write ? writes : posts)[url.pathname](body, aborted.signal));
  }

  const server = createServer((req, res) => {
    // Cookies are shared by every port of a host, so each hub has its own.
    handle(req, res, `sessionport_hub_${(server.address() as AddressInfo).port}`).catch((err: unknown) => {
      if (res.headersSent) return void res.destroy();
      const status = err instanceof HttpError ? err.status : 500;
      // The body may not have been read, and must not be taken for the next request.
      if (status === 413) res.setHeader('Connection', 'close');
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: messageOf(err) }));
    });
  });
  // Node's 5 s default can close a connection just as a busy client reuses it.
  server.keepAliveTimeout = 60_000;

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
  } catch (err) {
    rmSync(downloadDir, { recursive: true, force: true });
    throw err;
  }
  const shownHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  const base = `http://${isIP(shownHost) === 6 ? `[${shownHost}]` : shownHost}:${(server.address() as AddressInfo).port}/`;
  void startScan();

  let closing: Promise<void> | undefined;
  return {
    url: `${base}?token=${token}`,
    singleUseUrl() {
      const code = secret();
      singleUse.add(code);
      return `${base}?token=${code}`;
    },
    close: () =>
      (closing ??= (async () => {
        const closed = new Promise((done) => server.close(done));
        await Promise.all([scanner.close(), reader.close(), exporter.close()]);
        // A moment for answers on their way, such as that of a deletion that was just finished.
        server.closeIdleConnections();
        await Promise.race([closed, new Promise((done) => setTimeout(done, 500))]);
        server.closeAllConnections();
        await closed;
        rmSync(downloadDir, { recursive: true, force: true });
      })()),
  };
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'The request is too large');
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  } catch {
    throw new HttpError(400, 'The request is not valid JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Send a JSON object');
  return body as Record<string, unknown>;
}
