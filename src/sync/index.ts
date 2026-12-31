import { createHash, randomUUID } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { homedir, hostname } from 'os';
import { join } from 'path';
import { z } from 'zod';
import { sessionportDir } from '../paths.js';
import { type Bundle, checkBundle, decodeBundle, encodeBundle, hashBundle, SYNC_TOOLS, type SyncTool, validId } from './bundle.js';
import { isEncrypted, Sealer } from './crypto.js';
import { ClaudeFiles, CodexFiles, type LocalTool, writeBelow } from './files.js';
import { OpenCodeRows } from './opencode.js';
import { openStore, type Store } from './store.js';

/*
 * Every machine writes only its own manifest, so two machines that push at the
 * same time cannot drop each other's entries. An entry lists the revisions it
 * replaces; revisions no entry replaces are the current ones, and more than one
 * with different content means the session was continued on two machines.
 * Objects are never overwritten or deleted.
 */

export interface SyncOptions {
  /** s3://, gs://, https:// or file:// URL. Defaults to SESSIONPORT_ENDPOINT. */
  endpoint?: string;
  /** Only this tool. Default: all of them. */
  source?: string;
  /** Requires SESSIONPORT_PASSPHRASE. A passphrase that is set turns encryption on by itself. */
  encrypt?: boolean;
  /** Settle conflicts: pull takes the remote version (after a backup), push keeps the local one. */
  force?: boolean;
  s3Endpoint?: string;
  onMessage?: (message: string) => void;
  onProgress?: (message: string) => void;
}

export interface SyncFailure {
  session: string;
  reason: string;
}

/** Sessions are named `<tool>/<id>`. */
export interface PushResult {
  uploaded: string[];
  unchanged: number;
  /** The remote has a newer version; nothing was uploaded for these. */
  behind: string[];
  /** Continued on two machines. Both versions are stored. */
  conflicts: string[];
  failed: SyncFailure[];
}

export interface PullResult {
  downloaded: string[];
  unchanged: number;
  /** Local changes that have not been pushed. */
  ahead: string[];
  /** Left alone, unless `force` was given. */
  conflicts: string[];
  failed: SyncFailure[];
  /** Folder holding the local versions that `force` replaced. */
  backup?: string;
}

export interface StatusResult {
  synced: number;
  toPush: string[];
  toPull: string[];
  conflicts: string[];
  failed: SyncFailure[];
}

const entrySchema = z
  .object({
    tool: z.enum(SYNC_TOOLS),
    id: z.string(),
    rev: z.string().uuid(),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    object: z.string().regex(/^objects\/[0-9a-f-]{36}$/),
    updatedAt: z.number(),
    history: z.array(z.string().uuid()),
  })
  .refine((e) => validId(e.tool, e.id));
const manifestSchema = z.object({ v: z.literal(1), entries: z.array(entrySchema) });
const stateSchema = z.object({
  machine: z.string().uuid(),
  sessions: z.array(z.object({ entry: entrySchema, local: z.string() })),
});

type Entry = z.infer<typeof entrySchema>;
/** `local` is the hash seen here, which can differ from the entry's after a restore into another schema. */
type Saved = z.infer<typeof stateSchema>['sessions'][number];

const keyOf = (s: { tool: string; id: string }) => `${s.tool}/${s.id}`;
const lineage = (entries: Entry[]) => [...new Set(entries.flatMap((e) => [...e.history, e.rev]))];

type Verdict = 'synced' | 'push' | 'pull' | 'conflict';

/** Compares one session; `heads` are the current remote versions, newest first. */
function compare(local: string | undefined, saved: Saved | undefined, remote: Entry[]): { verdict: Verdict; heads: Entry[]; hash?: string } {
  if (local === undefined) saved = undefined;
  const replaced = new Set([...remote.flatMap((e) => e.history), ...(saved?.entry.history ?? [])]);
  const heads = remote.filter((e) => !replaced.has(e.rev)).sort((a, b) => b.updatedAt - a.updatedAt);
  if (local === undefined) return { verdict: 'pull', heads };

  const clean = saved?.local === local;
  const hash = clean ? saved!.entry.hash : local;
  const others = heads.filter((e) => e.hash !== hash);
  if (others.length === 0) return { verdict: heads.length > 0 ? 'synced' : 'push', heads, hash };
  if (saved && others.length === heads.length) {
    const { rev } = saved.entry;
    const oneVersion = heads.every((e) => e.hash === heads[0].hash);
    if (clean && oneVersion && heads.some((e) => e.history.includes(rev))) return { verdict: 'pull', heads, hash };
    if (!clean && heads.every((e) => e.rev === rev)) return { verdict: 'push', heads, hash };
  }
  return { verdict: 'conflict', heads, hash };
}

class Sync {
  readonly tools: SyncTool[];
  readonly saved = new Map<string, Saved>();
  readonly remote = new Map<string, Entry[]>();
  readonly message: (message: string) => void;
  readonly progress: (message: string) => void;
  private machine: string = randomUUID();
  private own: Entry[] = [];
  private store: Store;
  private sealer?: Sealer;
  private stateFile: string;

  constructor(private options: SyncOptions) {
    const endpoint = options.endpoint || process.env.SESSIONPORT_ENDPOINT;
    if (!endpoint) throw new Error('No sync endpoint: pass --endpoint or set SESSIONPORT_ENDPOINT.');
    this.tools = [...SYNC_TOOLS];
    if (options.source) {
      this.tools = SYNC_TOOLS.filter((t) => t === options.source);
      if (this.tools.length === 0) throw new Error(`Unknown source: ${options.source}. Use: ${SYNC_TOOLS.join(', ')}`);
    }
    if (willEncrypt(options)) this.sealer = new Sealer(process.env.SESSIONPORT_PASSPHRASE!);
    this.store = openStore(endpoint, { s3Endpoint: options.s3Endpoint, encrypted: this.sealer !== undefined });
    this.message = options.onMessage ?? ((m) => console.error(m));
    this.progress = options.onProgress ?? (() => {});

    // Tied to the machine and home: state copied along with dotfiles would claim
    // that sessions here are newer than what the other machine pushed.
    const place = [endpoint.replace(/\/+$/, ''), options.s3Endpoint ?? '', hostname().split('.')[0], homedir()];
    this.stateFile = createHash('sha256').update(place.join('\0')).digest('hex').slice(0, 32) + '.json';
  }

  async load(): Promise<void> {
    const path = join(sessionportDir(), 'sync', this.stateFile);
    if (existsSync(path)) {
      let state: z.infer<typeof stateSchema>;
      try {
        state = stateSchema.parse(JSON.parse(readFileSync(path, 'utf-8')));
      } catch {
        throw new Error(`Damaged sync state: ${path}. Delete it to start over; sessions that differ will be reported as conflicts.`);
      }
      this.machine = state.machine;
      for (const s of state.sessions) this.saved.set(keyOf(s.entry), s);
    }
    for (const name of await this.store.list('manifests/')) {
      if (!/^manifests\/[0-9a-f-]{36}\.json$/.test(name)) continue;
      const data = await this.store.get(name);
      if (!data) throw new Error(`${name} disappeared from the endpoint; try again.`);
      const plain = this.unseal(name, data);
      let entries: Entry[];
      try {
        entries = manifestSchema.parse(JSON.parse(plain.toString('utf-8'))).entries;
      } catch {
        throw new Error(`${name} is not a valid sync manifest.`);
      }
      if (name === this.manifestName) this.own = entries;
      for (const entry of entries) {
        const key = keyOf(entry);
        this.remote.set(key, [...(this.remote.get(key) ?? []), entry]);
      }
    }
  }

  saveState(): void {
    const state = { machine: this.machine, sessions: [...this.saved.values()] };
    writeBelow(sessionportDir(), `sync/${this.stateFile}`, Buffer.from(JSON.stringify(state)));
  }

  /** Remember that the local session matches these remote versions. */
  adopt(key: string, local: string, heads: Entry[]): void {
    const [entry] = heads;
    this.saved.set(key, { entry: { ...entry, history: lineage(heads).filter((r) => r !== entry.rev) }, local });
  }

  /** Called after the objects are stored; the local state follows the manifest, never leads it. */
  async publish(added: Saved[]): Promise<void> {
    if (added.length === 0) return;
    const replaced = new Set(added.flatMap((s) => s.entry.history));
    const own = [...this.own.filter((e) => !replaced.has(e.rev)), ...added.map((s) => s.entry)];
    await this.store.put(this.manifestName, this.seal(this.manifestName, Buffer.from(JSON.stringify({ v: 1, entries: own }))));
    this.own = own;
    for (const s of added) this.saved.set(keyOf(s.entry), s);
    this.saveState();
  }

  async upload(bundle: Bundle): Promise<string> {
    const object = `objects/${randomUUID()}`;
    await this.store.put(object, this.seal(object, await encodeBundle(checkBundle(bundle))));
    return object;
  }

  fetch(entry: Entry): Promise<Buffer | undefined> {
    return this.store.get(entry.object);
  }

  async unpack(entry: Entry, data: Buffer | undefined): Promise<Bundle> {
    if (!data) throw new Error('its data is missing from the endpoint');
    const bundle = await decodeBundle(this.unseal(entry.object, data));
    if (keyOf(bundle) !== keyOf(entry) || hashBundle(bundle) !== entry.hash) {
      throw new Error('the stored session does not match the manifest');
    }
    return bundle;
  }

  /** undefined when the tool cannot hold sessions on this machine. */
  open(tool: SyncTool): LocalTool | undefined {
    if (tool === 'claude') return new ClaudeFiles();
    if (tool === 'codex') return new CodexFiles();
    return OpenCodeRows.available() ? new OpenCodeRows(this.message) : undefined;
  }

  remoteOf(tool: SyncTool): [string, Entry[]][] {
    return [...this.remote].filter(([, entries]) => entries[0].tool === tool);
  }

  private get manifestName(): string {
    return `manifests/${this.machine}.json`;
  }

  private seal(name: string, data: Buffer): Buffer {
    return this.sealer ? this.sealer.seal(name, data) : data;
  }

  private unseal(name: string, data: Buffer): Buffer {
    if (this.sealer) return this.sealer.open(name, data);
    if (isEncrypted(data)) throw new Error('This endpoint is encrypted: set SESSIONPORT_PASSPHRASE.');
    return data;
  }
}

export function willEncrypt(options: Pick<SyncOptions, 'encrypt'>): boolean {
  if (process.env.SESSIONPORT_PASSPHRASE) return true;
  if (options.encrypt) throw new Error('Encryption needs a passphrase: set SESSIONPORT_PASSPHRASE.');
  return false;
}

const reasonOf = (err: unknown) => (err as Error).message;

// shortcut: one upload at a time, add a small pool when a first push is too slow.
const PUBLISH_EVERY = 50;

export async function push(options: SyncOptions = {}): Promise<PushResult> {
  const sync = new Sync(options);
  if (!willEncrypt(options)) {
    sync.message('Sessions are uploaded unencrypted. Use --encrypt with SESSIONPORT_PASSPHRASE to protect them.');
  }
  await sync.load();
  const result: PushResult = { uploaded: [], unchanged: 0, behind: [], conflicts: [], failed: [] };
  let pending: Saved[] = [];

  try {
    for (const tool of sync.tools) {
      const local = sync.open(tool);
      if (!local) continue;
      try {
        for (const id of local.ids()) {
          const key = keyOf({ tool, id });
          let bundle: Bundle | undefined;
          try {
            bundle = local.pack(id);
            if (bundle) checkBundle(bundle);
          } catch (err) {
            result.failed.push({ session: key, reason: reasonOf(err) });
            continue;
          }
          if (!bundle) continue;

          const seen = hashBundle(bundle);
          const saved = sync.saved.get(key);
          const remote = sync.remote.get(key) ?? [];
          const { verdict, heads, hash } = compare(seen, saved, remote);
          if (verdict === 'synced') {
            sync.adopt(key, seen, heads);
            result.unchanged++;
            continue;
          }
          if (verdict === 'pull') {
            result.behind.push(key);
            continue;
          }
          // Not touched here, but continued twice elsewhere: this version is not a third candidate.
          if (verdict === 'conflict' && !options.force && saved?.local === seen && heads.every((e) => e.history.includes(saved.entry.rev))) {
            result.conflicts.push(key);
            continue;
          }
          const settle = verdict === 'conflict' && options.force;
          if (verdict === 'conflict' && !settle) {
            result.conflicts.push(key);
            // This version is already stored next to the other one.
            if (heads.some((e) => e.hash === hash)) continue;
          }

          sync.progress(`Uploading ${key}`);
          // `hash` can name the version this one was restored from; what is uploaded now hashes to `seen`.
          const stored = remote.find((e) => e.hash === hash);
          const object = stored?.object ?? (await sync.upload(bundle));
          const history = lineage([...(saved ? [saved.entry] : []), ...(settle ? heads : [])]);
          const entry = { tool, id, rev: randomUUID(), hash: stored?.hash ?? seen, object, updatedAt: bundle.updatedAt, history };
          pending.push({ entry, local: seen });
          result.uploaded.push(key);
          if (pending.length >= PUBLISH_EVERY) {
            await sync.publish(pending);
            pending = [];
          }
        }
      } finally {
        local.close();
      }
    }
  } finally {
    // Also after a failure, so an interrupted first push continues where it stopped.
    await sync.publish(pending);
  }
  sync.saveState();
  return result;
}

export async function pull(options: SyncOptions = {}): Promise<PullResult> {
  const sync = new Sync(options);
  await sync.load();
  const result: PullResult = { downloaded: [], unchanged: 0, ahead: [], conflicts: [], failed: [] };
  const backup = `sync/backups/${new Date().toISOString().replace(/[:.]/g, '-')}`;

  try {
    for (const tool of sync.tools) {
      const remote = sync.remoteOf(tool);
      if (remote.length === 0) continue;
      const local = sync.open(tool);
      if (!local) {
        const message = `${remote.length} OpenCode session(s) not restored: start OpenCode once to create its database, then pull again.`;
        if (options.source) throw new Error(message);
        sync.message(message);
        continue;
      }
      try {
        for (const [key, entries] of remote) {
          const { id } = entries[0];
          let current: Bundle | undefined;
          try {
            current = local.pack(id);
          } catch (err) {
            result.failed.push({ session: key, reason: reasonOf(err) });
            continue;
          }
          const seen = current && hashBundle(current);
          const saved = sync.saved.get(key);
          const { verdict, heads, hash } = compare(seen, saved, entries);
          // A manifest whose entries all replace each other is damaged or forged.
          if (heads.length === 0 && !current) {
            result.failed.push({ session: key, reason: 'the manifests do not name a current version' });
            continue;
          }
          if (verdict === 'synced') {
            sync.adopt(key, seen!, heads);
            result.unchanged++;
            continue;
          }
          if (verdict === 'push') {
            result.ahead.push(key);
            continue;
          }
          if (verdict === 'conflict' && !options.force) {
            result.conflicts.push(key);
            continue;
          }
          // Not here yet, but continued on two machines: take the newest and say so.
          if (verdict === 'pull' && heads.some((e) => e.hash !== heads[0].hash)) result.conflicts.push(key);

          const target = heads.find((e) => e.hash !== hash)!;
          sync.progress(`Downloading ${key}`);
          const data = await sync.fetch(target);
          let restored: string;
          try {
            const bundle = await sync.unpack(target, data);
            if (verdict === 'conflict') {
              for (const file of current!.files) {
                writeBelow(sessionportDir(), `${backup}/${key}/${file.path}`, file.data, file.mtime);
              }
              result.backup = join(sessionportDir(), backup);
            }
            local.restore(bundle, seen);
            restored = hashBundle(local.pack(id)!);
          } catch (err) {
            result.failed.push({ session: key, reason: reasonOf(err) });
            continue;
          }
          if (verdict === 'conflict') {
            // A new revision that replaces every version, published by the next push.
            const history = lineage([...(saved ? [saved.entry] : []), ...heads]);
            sync.saved.set(key, { entry: { ...target, rev: randomUUID(), history }, local: restored });
          } else {
            sync.adopt(key, restored, heads.filter((e) => e.hash === target.hash));
          }
          // Every time: a pull that is killed must not turn what it restored into conflicts.
          sync.saveState();
          result.downloaded.push(key);
        }
      } finally {
        local.close();
      }
    }
  } finally {
    sync.saveState();
  }
  return result;
}

export async function status(options: SyncOptions = {}): Promise<StatusResult> {
  const sync = new Sync(options);
  await sync.load();
  const result: StatusResult = { synced: 0, toPush: [], toPull: [], conflicts: [], failed: [] };
  for (const tool of sync.tools) {
    const missing = new Map(sync.remoteOf(tool));
    const local = sync.open(tool);
    try {
      for (const id of local?.ids() ?? []) {
        const key = keyOf({ tool, id });
        missing.delete(key);
        let bundle: Bundle | undefined;
        try {
          bundle = local!.pack(id);
        } catch (err) {
          result.failed.push({ session: key, reason: reasonOf(err) });
          continue;
        }
        if (!bundle) continue;
        const { verdict } = compare(hashBundle(bundle), sync.saved.get(key), sync.remote.get(key) ?? []);
        if (verdict === 'synced') result.synced++;
        else ({ push: result.toPush, pull: result.toPull, conflict: result.conflicts })[verdict].push(key);
      }
    } finally {
      local?.close();
    }
    result.toPull.push(...missing.keys());
  }
  return result;
}
