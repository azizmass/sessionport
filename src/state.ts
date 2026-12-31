import Database from 'better-sqlite3';
import { closeSync, mkdirSync, openSync } from 'fs';
import { join } from 'path';
import { sessionportDir } from './paths.js';

export function statePath(name: string): string {
  return join(sessionportDir(), name);
}

/**
 * Open one of sessionport's own databases. SQLite makes each write atomic and
 * makes a second process wait for the first one instead of failing.
 */
export function openState(name: string, schema: string): Database.Database {
  mkdirSync(sessionportDir(), { recursive: true, mode: 0o700 });
  const path = statePath(name);
  // Created here because SQLite would make it readable by other users, and it holds session text.
  closeSync(openSync(path, 'a', 0o600));
  const db = new Database(path, { timeout: 15_000 });
  try {
    db.transaction(() => db.exec(schema)).immediate();
  } catch (err) {
    db.close();
    throw new Error(`Cannot use ${path}: ${(err as Error).message}`);
  }
  return db;
}
