import Database from 'better-sqlite3';
import { existsSync } from 'fs';
import { openState, statePath } from '../state.js';

/**
 * One row per session, tag and origin. `manual` tags were typed by the user; `auto` and
 * `llm` tags are replaced when that tagger runs again; `removed` remembers that
 * the user deleted a tag, so no tagger brings it back.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tag (
    source TEXT NOT NULL, session_id TEXT NOT NULL, tag TEXT NOT NULL, origin TEXT NOT NULL,
    PRIMARY KEY (source, session_id, tag, origin)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS tag_by_name ON tag (tag);
  CREATE TABLE IF NOT EXISTS tagged (
    source TEXT NOT NULL, session_id TEXT NOT NULL, origin TEXT NOT NULL, stamp TEXT NOT NULL,
    PRIMARY KEY (source, session_id, origin)
  ) WITHOUT ROWID;
`;

export type AutoOrigin = 'auto' | 'llm';

export interface SessionTag {
  tag: string;
  origin: 'manual' | AutoOrigin;
}

export interface TagCount {
  tag: string;
  count: number;
}

const FILE = 'tags.db';

function withTags<T>(run: (db: Database.Database) => T): T {
  const db = openState(FILE, SCHEMA);
  try {
    return db.transaction(run).immediate(db);
  } finally {
    db.close();
  }
}

/** Reading must not create the file: `list` and `inspect` also run where nothing was ever tagged. */
function readRows<T>(sql: string, ...params: unknown[]): T[] {
  if (!existsSync(statePath(FILE))) return [];
  const db = new Database(statePath(FILE), { readonly: true, timeout: 15_000 });
  try {
    // Another process may have created the file and not yet its tables.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'tag'").get()) return [];
    return db.prepare(sql).all(...params) as T[];
  } catch (err) {
    throw new Error(`Cannot read ${statePath(FILE)}: ${(err as Error).message}`);
  } finally {
    db.close();
  }
}

/** "Bug Fix" -> "bug-fix". Undefined when the text cannot be a tag. */
export function normalizeTag(raw: string): string | undefined {
  const tag = raw.normalize('NFC').trim().toLowerCase().replace(/\s+/g, '-');
  return /^[\p{L}\p{N}][\p{L}\p{M}\p{N}.+#/_-]{0,39}$/u.test(tag) ? tag : undefined;
}

function requireTag(raw: string): string {
  const tag = normalizeTag(raw);
  if (!tag) {
    throw new Error(
      `Invalid tag: ${JSON.stringify(raw)}. Use up to 40 letters, digits and . + # / _ -, starting with a letter or digit.`,
    );
  }
  return tag;
}

export function addTags(source: string, sessionId: string, tags: string[]): string[] {
  const clean = [...new Set(tags.map(requireTag))];
  withTags((db) => {
    const restore = db.prepare(
      `DELETE FROM tag WHERE source = ? AND session_id = ? AND tag = ? AND origin = 'removed'`,
    );
    const put = db.prepare(`INSERT OR IGNORE INTO tag VALUES (?, ?, ?, 'manual')`);
    for (const tag of clean) {
      restore.run(source, sessionId, tag);
      put.run(source, sessionId, tag);
    }
  });
  return clean;
}

/** Returns the tags the session had and no longer has. */
export function removeTags(source: string, sessionId: string, tags: string[]): string[] {
  const clean = [...new Set(tags.map(requireTag))];
  return withTags((db) => {
    const drop = db.prepare(
      `DELETE FROM tag WHERE source = ? AND session_id = ? AND tag = ? AND origin != 'removed'`,
    );
    const remember = db.prepare(`INSERT INTO tag VALUES (?, ?, ?, 'removed')`);
    const removed = clean.filter((tag) => drop.run(source, sessionId, tag).changes > 0);
    for (const tag of removed) remember.run(source, sessionId, tag);
    return removed;
  });
}

/**
 * Replace the tags one tagger gave a session. Other tags stay, and removed ones do not come back.
 * `stamp` identifies the version of the session that was read, see `taggedStamps`.
 */
export function setAutoTags(
  source: string,
  sessionId: string,
  tags: string[],
  origin: AutoOrigin,
  stamp: string,
): void {
  withTags((db) => {
    db.prepare('DELETE FROM tag WHERE source = ? AND session_id = ? AND origin = ?').run(source, sessionId, origin);
    const put = db.prepare(
      `INSERT OR IGNORE INTO tag SELECT @source, @sessionId, @tag, @origin WHERE NOT EXISTS
         (SELECT 1 FROM tag WHERE source = @source AND session_id = @sessionId AND tag = @tag AND origin = 'removed')`,
    );
    for (const tag of tags.map(requireTag)) put.run({ source, sessionId, tag, origin });
    db.prepare('INSERT OR REPLACE INTO tagged VALUES (?, ?, ?, ?)').run(source, sessionId, origin, stamp);
  });
}

export function sessionKey(source: string, sessionId: string): string {
  return `${source}\0${sessionId}`;
}

interface SessionRow {
  source: string;
  session_id: string;
}

/** Stamp each session had when this tagger last read it, by `sessionKey`. */
export function taggedStamps(origin: AutoOrigin): Map<string, string> {
  const rows = readRows<SessionRow & { stamp: string }>(
    'SELECT source, session_id, stamp FROM tagged WHERE origin = ?',
    origin,
  );
  return new Map(rows.map((r) => [sessionKey(r.source, r.session_id), r.stamp]));
}

export function getTags(source: string, sessionId: string): SessionTag[] {
  return readRows<SessionTag>(
    // max() puts "manual" before "llm" before "auto"
    `SELECT tag, max(origin) AS origin FROM tag
     WHERE source = ? AND session_id = ? AND origin != 'removed' GROUP BY tag ORDER BY tag`,
    source,
    sessionId,
  );
}

/** Every session's tags in one query, by `sessionKey`. */
export function allTags(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of readRows<SessionRow & { tag: string }>(
    `SELECT DISTINCT source, session_id, tag FROM tag WHERE origin != 'removed' ORDER BY tag`,
  )) {
    const key = sessionKey(r.source, r.session_id);
    out.set(key, [...(out.get(key) ?? []), r.tag]);
  }
  return out;
}

/** Tags with the number of sessions that carry them, most used first. */
export function countTags(source?: string): TagCount[] {
  return readRows<TagCount>(
    `SELECT tag, count(*) AS count FROM (SELECT DISTINCT source, session_id, tag FROM tag WHERE origin != 'removed')
     WHERE @source IS NULL OR source = @source
     GROUP BY tag ORDER BY count DESC, tag`,
    { source: source ?? null },
  );
}

/** Keys (see `sessionKey`) of the sessions that carry a tag. */
export function sessionsWithTag(tag: string): Set<string> {
  const rows = readRows<SessionRow>(
    `SELECT source, session_id FROM tag WHERE tag = ? AND origin != 'removed'`,
    requireTag(tag),
  );
  return new Set(rows.map((r) => sessionKey(r.source, r.session_id)));
}
