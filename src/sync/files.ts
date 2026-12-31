import { randomUUID } from 'crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { claudeProjectSlug } from '../importers/ids.js';
import { claudeProjectsDir, codexDir } from '../paths.js';
import { type Bundle, type BundleFile, CODEX_INDEX, codexRolloutId, hashBundle, validId } from './bundle.js';

export interface LocalTool {
  ids(): string[];
  /** undefined when the session does not exist here. */
  pack(id: string): Bundle | undefined;
  /** Writes the session, unless the local copy no longer has the hash the caller compared. */
  restore(bundle: Bundle, expected: string | undefined): void;
  close(): void;
}

export const CHANGED = 'the local session changed during the sync; run it again';
const TEMP = '.sessionport-tmp';

/** Symlinks are neither followed nor replaced: they can point outside the tool's folder. */
function entryType(path: string): 'dir' | 'file' | 'other' | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other';
}

/** Regular files below a folder, as paths relative to `root`. */
function walk(root: string, folder: string): string[] {
  if (entryType(join(root, folder)) !== 'dir') return [];
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return walk(root, path);
    return entry.isFile() && !entry.name.endsWith(TEMP) ? [path] : [];
  });
}

/** Temp file and rename, below `root` only. */
export function writeBelow(root: string, path: string, data: Buffer, mtime?: number): void {
  mkdirSync(root, { recursive: true });
  const segments = path.split('/');
  let folder = root;
  for (const segment of segments.slice(0, -1)) {
    folder = join(folder, segment);
    const type = entryType(folder);
    if (type === undefined) mkdirSync(folder, { mode: 0o700 });
    else if (type !== 'dir') throw new Error(`${folder} is not a regular folder`);
  }
  const target = join(root, ...segments);
  const type = entryType(target);
  if (type !== undefined && type !== 'file') throw new Error(`${target} is not a regular file`);

  const temp = join(dirname(target), `.${randomUUID()}${TEMP}`);
  try {
    writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    if (mtime !== undefined) utimesSync(temp, mtime / 1000, mtime / 1000);
    renameSync(temp, target);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

/** What Claude and Codex share: a session is a few files under one root. */
abstract class FileTool implements LocalTool {
  protected sessions: Map<string, string[]>;

  constructor(
    protected tool: 'claude' | 'codex',
    protected root: string,
  ) {
    this.sessions = this.scan();
  }

  /** Main transcript files by session id. */
  protected abstract scan(): Map<string, string[]>;
  protected abstract extraFiles(id: string, transcripts: string[]): BundleFile[];
  protected toPortable(path: string): string {
    return path;
  }
  protected toLocal(path: string): string {
    return path;
  }

  ids(): string[] {
    return [...this.sessions.keys()];
  }

  pack(id: string): Bundle | undefined {
    const transcripts = this.sessions.get(id);
    if (!transcripts) return undefined;
    const main = transcripts.map((path) => this.read(path));
    return {
      tool: this.tool,
      id,
      updatedAt: Math.max(...main.map((f) => f.mtime)),
      files: [...main, ...this.extraFiles(id, transcripts)],
    };
  }

  restore(bundle: Bundle, expected: string | undefined): void {
    this.sessions = this.scan();
    const current = this.pack(bundle.id);
    if ((current && hashBundle(current)) !== expected) throw new Error(CHANGED);

    // The transcript goes last: a tool that sees it can count on the rest.
    for (const file of [...bundle.files].reverse()) {
      // Claude's cleanup can leave such files behind without their transcript; those were never compared.
      const leftover = !current && file.path !== CODEX_INDEX && entryType(join(this.root, this.toLocal(file.path))) === 'file';
      if (!leftover) this.write(bundle.id, file);
    }
    const kept = new Set(bundle.files.map((f) => f.path));
    for (const file of current?.files ?? []) {
      // A session that was moved or archived elsewhere must not stay in both places.
      if (!kept.has(file.path) && file.path !== CODEX_INDEX) rmSync(join(this.root, this.toLocal(file.path)));
    }
    this.sessions = this.scan();
  }

  close(): void {}

  protected write(_id: string, file: BundleFile): void {
    writeBelow(this.root, this.toLocal(file.path), file.data, file.mtime);
  }

  protected read(path: string): BundleFile {
    const full = join(this.root, path);
    return { path: this.toPortable(path), mtime: lstatSync(full).mtimeMs, data: readFileSync(full) };
  }

  protected add(found: Map<string, string[]>, id: string | undefined, path: string): void {
    if (id && validId(this.tool, id)) found.set(id, [...(found.get(id) ?? []), path]);
  }
}

/**
 * Claude files a session under a folder named after its working directory, and
 * looks for it there. The home part of that name differs between machines, so
 * it travels as `~`, which Claude itself never writes.
 */
export class ClaudeFiles extends FileTool {
  constructor() {
    super('claude', claudeProjectsDir());
  }

  protected scan(): Map<string, string[]> {
    const found = new Map<string, string[]>();
    if (!lstatSync(this.root, { throwIfNoEntry: false })) return found;
    for (const project of readdirSync(this.root, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      for (const entry of readdirSync(join(this.root, project.name), { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        this.add(found, entry.name.slice(0, -'.jsonl'.length), `${project.name}/${entry.name}`);
      }
    }
    return found;
  }

  /** Subagent transcripts and stored tool results live in a folder named after the session. */
  protected extraFiles(_id: string, transcripts: string[]): BundleFile[] {
    return transcripts.flatMap((path) => walk(this.root, path.slice(0, -'.jsonl'.length))).map((path) => this.read(path));
  }

  protected toPortable(path: string): string {
    const home = claudeProjectSlug(homedir());
    return path.startsWith(`${home}-`) || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
  }

  protected toLocal(path: string): string {
    return path.startsWith('~') ? claudeProjectSlug(homedir()) + path.slice(1) : path;
  }
}

interface IndexLine {
  id: string;
  thread_name?: string;
  updated_at: string;
}

function parseIndexLine(line: string): IndexLine | undefined {
  try {
    const { id, thread_name, updated_at } = JSON.parse(line) as Record<string, unknown>;
    if (typeof id !== 'string' || typeof updated_at !== 'string') return undefined;
    return { id, ...(typeof thread_name === 'string' && { thread_name }), updated_at };
  } catch {
    return undefined;
  }
}

/** Rollout files, plus the session's line of `session_index.jsonl`, which holds its name. */
export class CodexFiles extends FileTool {
  constructor() {
    super('codex', codexDir());
  }

  protected scan(): Map<string, string[]> {
    const found = new Map<string, string[]>();
    for (const path of [...walk(this.root, 'sessions'), ...walk(this.root, 'archived_sessions')]) {
      this.add(found, codexRolloutId(path), path);
    }
    return found;
  }

  private indexLines(): string[] {
    const path = join(this.root, CODEX_INDEX);
    return lstatSync(path, { throwIfNoEntry: false }) ? readFileSync(path, 'utf-8').split('\n').filter(Boolean) : [];
  }

  protected extraFiles(id: string): BundleFile[] {
    const entry = this.indexLines()
      .map(parseIndexLine)
      .filter((line) => line?.id === id)
      .sort((a, b) => Date.parse(a!.updated_at) - Date.parse(b!.updated_at))
      .pop();
    return entry ? [{ path: CODEX_INDEX, mtime: 0, data: Buffer.from(JSON.stringify(entry) + '\n') }] : [];
  }

  protected write(id: string, file: BundleFile): void {
    if (file.path !== CODEX_INDEX) return super.write(id, file);
    const entry = parseIndexLine(file.data.toString('utf-8'));
    if (entry?.id !== id) throw new Error('unexpected index entry in the session');
    const others = this.indexLines().filter((line) => parseIndexLine(line)?.id !== id);
    writeBelow(this.root, CODEX_INDEX, Buffer.from([...others, JSON.stringify(entry)].join('\n') + '\n'));
  }
}
