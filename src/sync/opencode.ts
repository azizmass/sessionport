import { existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import { backupDatabase, hasTable, resolveProject } from '../importers/opencode.js';
import { opencodeDbPath } from '../paths.js';
import { type Bundle, hashBundle, OPENCODE_ROWS, validId } from './bundle.js';
import { CHANGED, type LocalTool } from './files.js';

type Value = string | number | null;
type Row = Record<string, Value>;

/**
 * Both layouts: `session` with `message` + `part` (and the events they are
 * projected from), and `session_v2` with `session_message`, whose newest
 * version keeps the text in `session_part`. Parents come before children.
 */
const TABLES = [
  { name: 'session', owner: 'id', order: 'id' },
  { name: 'session_v2', owner: 'id', order: 'id' },
  { name: 'event_sequence', owner: 'aggregate_id', order: 'aggregate_id' },
  { name: 'event', owner: 'aggregate_id', order: 'seq, id' },
  { name: 'message', owner: 'session_id', order: 'id' },
  { name: 'part', owner: 'session_id', order: 'id' },
  { name: 'todo', owner: 'session_id', order: 'position' },
  { name: 'session_message', owner: 'session_id', order: 'seq, id' },
  { name: 'session_part', owner: 'session_id', order: 'message_id, ordinal' },
];
/** One row per session. Replacing it would cascade into tables that are not synced. */
const PARENTS = new Set(['session', 'session_v2', 'event_sequence']);

/**
 * Left on the machine: a workspace id and tool approvals mean nothing (or too
 * much) elsewhere, and the rest is run state that could make OpenCode resume a
 * turn or would count merely looking at a session as a change.
 */
const LOCAL_COLUMNS = new Set([
  'workspace_id', 'permission', 'time_busy', 'time_idle', 'time_viewed', 'idle_outcome',
  'time_suspended', 'resume_attempts', 'doorbell', 'owner_id',
]);

/** Attachments kept in separate tables; reported instead of silently missing. */
const NOT_SYNCED = ['blob_ref', 'blob_ref_v2', 'session_asset'];

/** `/home/me/app` ⇄ `~/app`, because the home directory differs between machines. */
function toPortable(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(home + '/') || path.startsWith(home + '\\') ? '~' + path.slice(home.length) : path;
}

function toLocal(path: string): string {
  return /^~(?:[/\\]|$)/.test(path) ? homedir() + path.slice(1) : path;
}

function mapPaths(row: Row, map: (path: string) => string): Row {
  const mapped = { ...row };
  // The older layout repeats the directory in `path`, without its leading slash.
  if (typeof row.path === 'string') {
    const full = row.path.startsWith('~') ? row.path : '/' + row.path;
    const moved = map(full);
    if (moved !== full) mapped.path = moved.replace(/^\//, '');
  }
  for (const column of ['directory', 'worktree']) {
    const value = mapped[column];
    if (typeof value === 'string') mapped[column] = map(value);
  }
  return mapped;
}

export class OpenCodeRows implements LocalTool {
  private db: Database.Database;
  private tables: typeof TABLES;

  constructor(private onMessage: (message: string) => void) {
    this.db = new Database(opencodeDbPath(), { readonly: true });
    this.tables = TABLES.filter((t) => hasTable(this.db, t.name));
  }

  static available(): boolean {
    return existsSync(opencodeDbPath());
  }

  close(): void {
    this.db.close();
  }

  ids(): string[] {
    const ids = this.tables
      .filter((t) => t.name === 'session' || t.name === 'session_v2')
      .flatMap((t) => this.db.prepare(`SELECT id FROM ${t.name}`).pluck().all() as string[]);
    for (const table of NOT_SYNCED) {
      if (hasTable(this.db, table) && this.db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) {
        this.onMessage(`OpenCode attachments in "${table}" are not synced.`);
      }
    }
    return [...new Set(ids)].filter((id) => validId('opencode', id));
  }

  pack(id: string): Bundle | undefined {
    // In a transaction, so a running OpenCode cannot change the session halfway through.
    return this.db.transaction(() => packRows(this.db, this.tables, id))();
  }

  restore(bundle: Bundle, expected: string | undefined): void {
    const rows = parseRows(bundle);
    const count = (table: string) => rows.filter((r) => r.table === table && r.row).length;
    const needed = count('session_message') > 0 || count('message') === 0
      ? ['session_v2', 'session_message', 'session_part']
      : ['session', 'message', 'part'];
    const has = (name: string) => this.tables.some((t) => t.name === name);
    const missing = needed.find((name) => count(name) > 0 && !has(name));
    if (missing || !['session', 'session_v2'].some((name) => count(name) > 0 && has(name))) {
      throw new Error('this OpenCode version stores sessions differently; install the same version as on the other machine');
    }

    backupDatabase(opencodeDbPath());
    const db = new Database(opencodeDbPath(), { fileMustExist: true });
    try {
      db.pragma('foreign_keys = ON');
      db.transaction(() => {
        const current = packRows(db, this.tables, bundle.id);
        if ((current && hashBundle(current)) !== expected) throw new Error(CHANGED);
        writeRows(db, this.tables, bundle.id, rows);
      }).immediate();
    } finally {
      db.close();
    }
  }
}

function packRows(db: Database.Database, tables: typeof TABLES, id: string): Bundle | undefined {
  const lines: string[] = [];
  const empty: string[] = [];
  const projects = new Set<Value>();
  let updatedAt = 0;
  for (const { name, owner, order } of tables) {
    const before = lines.length;
    for (const row of db.prepare(`SELECT * FROM ${name} WHERE ${owner} = ? ORDER BY ${order}`).iterate(id) as Iterable<Row>) {
      for (const column of LOCAL_COLUMNS) delete row[column];
      if (name === 'session' || name === 'session_v2') {
        projects.add(row.project_id);
        updatedAt = Math.max(updatedAt, Number(row.time_updated));
      }
      lines.push(JSON.stringify({ table: name, row: mapPaths(row, toPortable) }) + '\n');
    }
    // Said out loud, so that clearing a list elsewhere differs from not having the table.
    if (lines.length === before && !PARENTS.has(name)) empty.push(JSON.stringify({ table: name, row: null }) + '\n');
  }
  lines.push(...empty);
  if (updatedAt === 0 && projects.size === 0) return undefined;
  if (hasTable(db, 'project')) {
    const select = db.prepare('SELECT id, worktree, vcs FROM project WHERE id = ?');
    for (const project of projects) {
      const row = select.get(project) as Row | undefined;
      if (row) lines.push(JSON.stringify({ table: 'project', row: mapPaths(row, toPortable) }) + '\n');
    }
  }
  // Joined as buffers: a long session does not fit in one JavaScript string.
  const data = Buffer.concat(lines.map((line) => Buffer.from(line)));
  return { tool: 'opencode', id, updatedAt, files: [{ path: OPENCODE_ROWS, mtime: updatedAt, data }] };
}

interface TableRow {
  table: string;
  /** null: the table exists on the other machine and holds nothing for this session. */
  row: Row | null;
}

function parseRows(bundle: Bundle): TableRow[] {
  const { data } = bundle.files[0];
  const rows: TableRow[] = [];
  for (let start = 0; start < data.length; ) {
    const newline = data.indexOf(10, start);
    const end = newline === -1 ? data.length : newline;
    let line: TableRow;
    try {
      line = JSON.parse(data.toString('utf-8', start, end)) as TableRow;
    } catch {
      throw new Error('the stored session is damaged');
    }
    const { table, row } = line;
    start = end + 1;
    const owner = TABLES.find((t) => t.name === table)?.owner;
    if (row === null && owner) {
      rows.push({ table, row });
      continue;
    }
    const valid =
      row &&
      (table === 'project' ? typeof row.id === 'string' && typeof row.worktree === 'string' : owner && row[owner] === bundle.id) &&
      Object.values(row).every((v) => v === null || typeof v === 'string' || typeof v === 'number');
    if (!valid) throw new Error('unexpected row in the session');
    rows.push({ table, row: mapPaths(row, toLocal) });
  }
  return rows;
}

function writeRows(db: Database.Database, tables: typeof TABLES, id: string, rows: TableRow[]): void {
  const now = Date.now();
  const projects = hasTable(db, 'project');
  const rowsOf = (table: string) => rows.flatMap((r) => (r.table === table && r.row ? [r.row] : []));
  const known = new Map(rowsOf('project').map((row) => [row.id, row]));

  for (const { name, owner } of tables) {
    // The other machine may not have this table; that says nothing about the rows here.
    if (!rows.some((r) => r.table === name)) continue;
    const mine = rowsOf(name);
    if (!PARENTS.has(name)) db.prepare(`DELETE FROM ${name} WHERE ${owner} = ?`).run(id);
    // Column names come from this database, never from the bundle.
    const columns = (db.pragma(`table_info(${name})`) as { name: string }[])
      .map((c) => c.name)
      .filter((c) => !LOCAL_COLUMNS.has(c));

    for (const row of mine) {
      if (projects && 'project_id' in row) row.project_id = localProject(db, row, known.get(row.project_id), now);
      const used = columns.filter((c) => c in row);
      const update = PARENTS.has(name)
        ? ` ON CONFLICT(${owner}) DO UPDATE SET ${used.map((c) => `"${c}" = excluded."${c}"`).join(', ')}`
        : '';
      db.prepare(
        `INSERT INTO ${name} (${used.map((c) => `"${c}"`).join(', ')}) VALUES (${used.map(() => '?').join(', ')})${update}`,
      ).run(used.map((c) => row[c]));
    }
  }
}

/** The project row a session needs. Ids derived from a path differ between machines. */
function localProject(db: Database.Database, row: Row, bundled: Row | undefined, now: number): Value {
  if (db.prepare('SELECT 1 FROM project WHERE id = ?').get(row.project_id)) return row.project_id;
  const directory = String(row.directory);
  // On Windows, merely checking a `\\server\share` path contacts that server.
  const usable = row.project_id !== 'global' && !/^[\\/]{2}/.test(directory) && existsSync(directory);
  const project = usable ? resolveProject(db, directory, now) : bundled;
  if (!project) throw new Error('the session belongs to a project that is not in the backup');
  db.prepare(
    `INSERT OR IGNORE INTO project (id, worktree, vcs, sandboxes, time_created, time_updated) VALUES (?, ?, ?, '[]', ?, ?)`,
  ).run(project.id, project.worktree, project.vcs, now, now);
  return project.id;
}
