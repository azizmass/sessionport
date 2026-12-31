import { createHash } from 'crypto';
import { existsSync } from 'fs';
import Database from 'better-sqlite3';
import { isPlaceholderTitle } from '../ir/normalize.js';
import type { SessionIR } from '../ir/types.js';
import { openState, statePath } from '../state.js';

/**
 * Changes when the conversation or its title does. Dates and ids are left out, and with
 * them the "Untitled · <time>" titles: some readers make them up on every read.
 */
export function contentHash(session: SessionIR): string {
  const title = isPlaceholderTitle(session.title) ? '' : session.title;
  const parts = session.messages.map((m) => [m.role, m.parts.map((p) => ({ ...p, id: undefined, toolCallId: undefined }))]);
  return createHash('sha256').update(JSON.stringify([title, parts])).digest('hex');
}

/** Which session was imported: the tool and id it came from, where it went, and how. */
export interface ImportKey {
  source: string;
  id: string;
  target: string;
  mode: string;
}

const FILE = 'run.db';
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS imports (
    source TEXT NOT NULL, id TEXT NOT NULL, target TEXT NOT NULL, mode TEXT NOT NULL,
    hash TEXT NOT NULL, new_id TEXT
  );
  CREATE INDEX IF NOT EXISTS imports_key ON imports (source, id, target, mode);
  CREATE INDEX IF NOT EXISTS imports_copy ON imports (target, new_id);
  CREATE TABLE IF NOT EXISTS exports (path TEXT PRIMARY KEY, hash TEXT NOT NULL);
`;

/** What sessionport imported and exported before, so that running again repeats none of it. */
export class RunState {
  private db: Database.Database;

  /** A dry run must not leave a file behind when there is none yet. */
  constructor(dryRun = false) {
    if (dryRun && !existsSync(statePath(FILE))) {
      this.db = new Database(':memory:');
      this.db.exec(SCHEMA);
    } else {
      this.db = openState(FILE, SCHEMA);
      // Commits without waiting for the disk: a kill between a copy and its record would repeat the import.
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = NORMAL');
    }
  }

  /** Holds the write lock while `work` runs, so two processes cannot both import a session. */
  exclusive<T>(work: () => T): T {
    return this.db.transaction(work).immediate();
  }

  /** Content hashes of the session at each time it was imported. */
  importedHashes({ source, id, target, mode }: ImportKey): string[] {
    return this.db
      .prepare('SELECT hash FROM imports WHERE source = ? AND id = ? AND target = ? AND mode = ?')
      .pluck()
      .all(source, id, target, mode) as string[];
  }

  recordImport({ source, id, target, mode }: ImportKey, hash: string, newId?: string): void {
    this.db.prepare('INSERT INTO imports VALUES (?, ?, ?, ?, ?, ?)').run(source, id, target, mode, hash, newId ?? null);
  }

  /** Whether sessionport put this session into `tool`. */
  isCopy(tool: string, id: string): boolean {
    return this.db.prepare('SELECT 1 FROM imports WHERE target = ? AND new_id = ?').get(tool, id) !== undefined;
  }

  exportedHash(path: string): string | undefined {
    return this.db.prepare('SELECT hash FROM exports WHERE path = ?').pluck().get(path) as string | undefined;
  }

  recordExport(path: string, hash: string): void {
    this.db.prepare('INSERT OR REPLACE INTO exports VALUES (?, ?)').run(path, hash);
  }

  close(): void {
    this.db.close();
  }
}
