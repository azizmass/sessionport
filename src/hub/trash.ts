import Database from 'better-sqlite3';
import {
  appendFileSync, chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  readSync, renameSync, rmSync, writeFileSync,
} from 'fs';
import { basename, dirname, join } from 'path';
import { claudeProjectsDir, codexDir, codexIndexPath, opencodeDbPath, sessionportDir } from '../paths.js';

export const trashDir = (): string => join(sessionportDir(), 'trash');

interface Manifest {
  tool: string;
  id: string;
  deletedAt: string;
  /** Files and folders: where each was, and its name in this trash folder. */
  files: { from: string; name: string }[];
  /** Lines taken out of Codex's session index. */
  indexLines?: string[];
}

const MANIFEST = 'sessionport-trash.json';
const ROWS = 'rows.db';

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const removers: Record<string, (id: string, dir: string, manifest: Manifest) => void> = {
  claude: (id, dir, manifest) => moveOut(claudeFiles(id), dir, manifest),
  codex: removeCodex,
  opencode: removeOpenCode,
};

/** Tools whose sessions this can delete. */
export const deletableTools = (): string[] => Object.keys(removers);

/** Move a session to its own folder in the trash. Returns the folder's name. */
export function trashSession(tool: string, id: string): string {
  if (!Object.hasOwn(removers, tool)) throw new Error(`Sessions of ${tool} cannot be deleted`);
  const deletedAt = new Date().toISOString();
  const base = `${deletedAt.replace(/[:.]/g, '-')}_${tool}_${id.replace(/[^\w-]/g, '_').slice(0, 80)}`;
  mkdirSync(trashDir(), { recursive: true, mode: 0o700 });
  let name = base;
  for (let n = 2; existsSync(join(trashDir(), name)); n++) name = `${base}_${n}`;
  const dir = join(trashDir(), name);
  mkdirSync(dir, { mode: 0o700 });
  try {
    removers[tool](id, dir, { tool, id, deletedAt, files: [] });
  } catch (err) {
    // Only what holds nothing is cleared: a manifest means something may have been moved here.
    if (!existsSync(join(dir, MANIFEST))) rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  return name;
}

/** Put a deleted session back where it was. */
export function restoreSession(name: string): { tool: string; id: string } {
  if (basename(name) !== name || name.startsWith('.')) throw new Error(`Not a trash folder name: ${name}`);
  const dir = join(trashDir(), name);
  if (!existsSync(join(dir, MANIFEST))) throw new Error(`Nothing to restore in ${dir}`);
  const { tool, id, files, indexLines } = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf-8')) as Manifest;

  // A file that is not in the folder never left: the deletion was cut short.
  const moved = files.filter((f) => exists(join(dir, f.name)));
  const taken = moved.find((f) => exists(f.from));
  if (taken) throw new Error(`${taken.from} exists again. Move it away first; the deleted copy is in ${dir}`);
  if (existsSync(join(dir, ROWS))) restoreOpenCode(join(dir, ROWS));
  for (const f of moved) {
    mkdirSync(dirname(f.from), { recursive: true });
    move(join(dir, f.name), f.from);
  }
  if (indexLines?.length) {
    editCodexIndex((lines) => [...lines, ...indexLines.filter((line) => !lines.includes(line))]);
  }
  rmSync(dir, { recursive: true, force: true });
  return { tool, id };
}

const save = (dir: string, manifest: Manifest): void =>
  writeFileSync(join(dir, MANIFEST), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });

const exists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function move(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    // A copy could miss what the tool writes meanwhile, and then the original would be deleted.
    throw new Error(`${from} is on another file system than ${trashDir()}, so it cannot be moved there safely. Delete it by hand.`);
  }
}

/** All of the files and `alsoDo`, or nothing. The manifest is written first, so an interrupted move can be undone. */
function moveOut(paths: string[], dir: string, manifest: Manifest, alsoDo = () => {}): void {
  // Numbered, as the same name can occur in two folders.
  manifest.files = paths.map((from, i) => ({ from, name: `${i}_${basename(from)}` }));
  save(dir, manifest);
  const done: Manifest['files'] = [];
  try {
    for (const file of manifest.files) {
      move(file.from, join(dir, file.name));
      done.push(file);
    }
    alsoDo();
  } catch (err) {
    for (const file of done) move(join(dir, file.name), file.from);
    rmSync(join(dir, MANIFEST));
    throw err;
  }
}

/** The transcript, and the folder next to it with its subagents and tool results. In every project that has the id. */
function claudeFiles(id: string): string[] {
  const files: string[] = [];
  for (const project of readdirSync(claudeProjectsDir())) {
    const folder = join(claudeProjectsDir(), project);
    let entries: string[];
    try {
      entries = readdirSync(folder);
    } catch {
      continue;
    }
    // Compared with the names on disk, so an id is never used as a path.
    if (!entries.includes(`${id}.jsonl`)) continue;
    files.push(...[`${id}.jsonl`, id].filter((name) => entries.includes(name)).map((name) => join(folder, name)));
  }
  if (!files.length) throw new Error(`Claude session not found: ${id}`);
  return files;
}

function removeCodex(id: string, dir: string, manifest: Manifest): void {
  if (!/^[\w-]{8,}$/.test(id)) throw new Error(`Not a Codex session id: ${id}`);
  const root = join(codexDir(), 'sessions');
  const files = (readdirSync(root, { recursive: true }) as string[])
    .filter((f) => basename(f).startsWith('rollout-') && f.endsWith(`-${id}.jsonl`))
    .map((f) => join(root, f));
  if (!files.length) throw new Error(`Codex session not found: ${id}`);

  const isMine = (line: string): boolean => {
    try {
      return JSON.parse(line).id === id;
    } catch {
      return false;
    }
  };
  if (existsSync(codexIndexPath())) manifest.indexLines = readFileSync(codexIndexPath(), 'utf-8').split('\n').filter(isMine);
  moveOut(files, dir, manifest, () => {
    if (manifest.indexLines?.length) editCodexIndex((lines) => lines.filter((line) => !isMine(line)));
  });
}

/** Codex may append to the file at any moment: what arrives while it is replaced is carried over. */
function editCodexIndex(edit: (lines: string[]) => string[]): void {
  const path = codexIndexPath();
  const temp = `${path}.sessionport-${process.pid}`;
  const old = openSync(path, 'a+');
  try {
    const content = readFileSync(old);
    const complete = content.lastIndexOf(10) + 1;
    const lines = content.toString('utf-8', 0, complete).split('\n').slice(0, -1);
    writeFileSync(temp, edit(lines).map((line) => line + '\n').join(''));
    chmodSync(temp, fstatSync(old).mode);
    renameSync(temp, path);
    const added = Buffer.alloc(fstatSync(old).size - complete);
    if (added.length) appendFileSync(path, added.subarray(0, readSync(old, added, 0, added.length, complete)));
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  } finally {
    closeSync(old);
  }
}

const PARENTS = new Set(['session', 'session_v2', 'message', 'session_message']);
const PARTS = new Set(['message', 'part', 'todo', 'session_message', 'session_part']);

/**
 * The tables with rows of one session, for any OpenCode version: the known ones, and all
 * that refer to a session. What only mentions one, such as an automation, is left alone.
 */
function sessionTables(db: Database.Database): { name: string; owner: string }[] {
  const names = db.prepare(`SELECT name FROM main.sqlite_master WHERE type = 'table'`).pluck().all() as string[];
  return names.flatMap((name) => {
    if (name === 'session' || name === 'session_v2') return [{ name, owner: 'id' }];
    if (name === 'event' || name === 'event_sequence') return [{ name, owner: 'aggregate_id' }];
    const refers = (db.pragma(`main.foreign_key_list(${quote(name)})`) as { table: string }[]).some((k) => PARENTS.has(k.table));
    const columns = db.pragma(`main.table_info(${quote(name)})`) as { name: string }[];
    return (refers || PARTS.has(name)) && columns.some((c) => c.name === 'session_id') ? [{ name, owner: 'session_id' }] : [];
  });
}

function openWithTrash(rows: string): Database.Database {
  const db = new Database(opencodeDbPath(), { fileMustExist: true });
  try {
    // Off, so that nothing is deleted by a cascade that was not saved first.
    db.pragma('foreign_keys = OFF');
    db.prepare('ATTACH ? AS trash').run(rows);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

function removeOpenCode(id: string, dir: string, manifest: Manifest): void {
  const rows = join(dir, ROWS);
  closeSync(openSync(rows, 'a', 0o600));
  const db = openWithTrash(rows);
  try {
    const tables = sessionTables(db);
    // Saved and committed first: a commit across two files is not atomic if the machine stops halfway.
    db.transaction(() => {
      for (const { name, owner } of tables) {
        db.prepare(`CREATE TABLE trash.${quote(name)} AS SELECT * FROM main.${quote(name)} WHERE ${owner} = ?`).run(id);
      }
    })();
    const saved = (name: string) => db.prepare(`SELECT 1 FROM trash.${quote(name)} LIMIT 1`).get();
    if (!tables.some(({ name, owner }) => owner === 'id' && saved(name))) {
      throw new Error(`OpenCode session not found: ${id}`);
    }
    db.transaction(() => {
      for (const { name, owner } of tables) {
        const table = quote(name);
        const unsaved = db.prepare(`SELECT * FROM main.${table} WHERE ${owner} = ? EXCEPT SELECT * FROM trash.${table}`);
        if (unsaved.get(id)) throw new Error('OpenCode changed the session meanwhile. Close it there and try again.');
        db.prepare(`DELETE FROM main.${table} WHERE ${owner} = ?`).run(id);
      }
      save(dir, manifest);
    }).immediate();
  } catch (err) {
    rmSync(join(dir, MANIFEST), { force: true });
    throw err;
  } finally {
    db.close();
  }
}

function restoreOpenCode(rows: string): void {
  const db = openWithTrash(rows);
  try {
    db.transaction(() => {
      const known = new Map(sessionTables(db).map((t) => [t.name, t.owner]));
      const names = db.prepare(`SELECT name FROM trash.sqlite_master WHERE type = 'table'`).pluck().all() as string[];
      for (const name of names) {
        const table = quote(name);
        if (!db.prepare(`SELECT 1 FROM trash.${table} LIMIT 1`).get()) continue;
        const owner = known.get(name);
        if (!owner) throw new Error(`This OpenCode version has no table "${name}". The deleted session stays in ${rows}`);
        if (db.prepare(`SELECT 1 FROM main.${table} WHERE ${owner} IN (SELECT ${owner} FROM trash.${table}) LIMIT 1`).get()) {
          throw new Error(`The session exists in OpenCode again. The deleted copy is in ${rows}`);
        }
        const columnsOf = (schema: string) =>
          (db.pragma(`${schema}.table_info(${table})`) as { name: string }[]).map((c) => c.name);
        const now = new Set(columnsOf('main'));
        const columns = columnsOf('trash').filter((c) => now.has(c)).map(quote).join(', ');
        db.prepare(`INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM trash.${table}`).run();
      }
    }).immediate();
  } finally {
    db.close();
  }
}
