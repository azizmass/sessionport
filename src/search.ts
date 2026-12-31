import Database from 'better-sqlite3';
import { delegatedAgents, sessionModels } from './ir/facets.js';
import { callFiles, callInput } from './ir/files.js';
import { typedText } from './ir/normalize.js';
import type { MessageIR, SessionIR, ToolCallPart } from './ir/types.js';
import type { SessionStamp } from './readers/types.js';
import { relatedTerms } from './search-terms.js';
import { openState } from './state.js';
import { sessionKey, sessionsWithTag } from './tags/store.js';
import { getReader, sourceNames } from './tools.js';

/** Raise when the schema, or what goes in a row, changes: the index is then built again. */
const VERSION = 2;
const SCHEMA = `
  DROP TABLE IF EXISTS session;
  DROP TABLE IF EXISTS message;
  CREATE TABLE session (
    id INTEGER PRIMARY KEY, source TEXT NOT NULL, session_id TEXT NOT NULL, stamp TEXT NOT NULL,
    title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, cwd TEXT,
    models TEXT NOT NULL, agents TEXT NOT NULL,
    UNIQUE (source, session_id)
  );
  CREATE VIRTUAL TABLE message USING fts5(
    title, prompt, reply, tools, files, tokenize = 'porter unicode61'
  );
  PRAGMA user_version = ${VERSION};
`;

/** A message's rowid is its session's id times this, plus its position. Row 0 is the title. */
const ROWS = 1_000_000;
const MAX_TEXT = 20_000;
const MAX_CALL = 2_000;

const WEIGHTS = '8.0, 5.0, 2.0, 1.0, 1.0';
const RELATED_WEIGHT = 0.6;
const SPREAD_WEIGHT = 0.5;
// shortcut: words after this many are ignored, raise it if pasted paragraphs become real queries.
const MAX_CONCEPTS = 32;

const STOPWORDS = new Set(
  (
    'a an the i we you me my our your it its is are was were be been am do did does have had has ' +
    'in on at of for to from with by and or that this these those there where when which what who how why ' +
    'about some any all can could would should find show give session sessions conversation conversations'
  ).split(' '),
);

export interface IndexOptions {
  sources?: string[];
  onError?: (message: string) => void;
  /** Called after each session that had to be read. */
  onProgress?: (done: number, total: number) => void;
}

export interface IndexResult {
  /** Sessions read because they are new or changed. */
  indexed: number;
  /** Sessions dropped because they no longer exist. */
  removed: number;
  /** Sessions of these sources now in the index. */
  total: number;
}

export interface SearchFilters extends IndexOptions {
  /** False searches what is indexed already, without looking for changes first. */
  refresh?: boolean;
  tag?: string;
  limit?: number;
  /** More words for what the query is about, for example from a model. */
  extraTerms?: string[];
}

export interface SearchHit {
  source: string;
  sessionId: string;
  title: string;
  updatedAt: number;
  cwd?: string;
  score: number;
  snippet: string;
}

interface SessionRow {
  id: number;
  source: string;
  session_id: string;
  stamp: string;
  title: string;
  created_at: number;
  updated_at: number;
  cwd: string | null;
  /** JSON arrays. */
  models: string;
  agents: string;
}

/** Every session of a source with a string that changes when the session does. */
export function listStamps(source: string): SessionStamp[] {
  const reader = getReader(source);
  return (
    reader.sessionStamps?.() ??
    reader.listSessions().map((s) => ({ id: s.id, stamp: String(s.updatedAt) }))
  );
}

function openIndex(): Database.Database {
  const db = openState('search.db', '');
  try {
    // One transaction per session: with the default journal a first index waits for the disk most of the time.
    try {
      db.pragma('journal_mode = WAL');
    } catch {
      // Another process is using the index. Either journal is safe, the next run switches it.
    }
    db.pragma('synchronous = NORMAL');
    db.pragma('wal_autocheckpoint = 10000');
    db.transaction(() => {
      if (db.pragma('user_version', { simple: true }) !== VERSION) db.exec(SCHEMA);
    }).immediate();
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

function callText(call: ToolCallPart): string {
  const input = callInput(call);
  const values: string[] = [call.name];
  if (typeof call.input === 'string' && Object.keys(input).length === 0) values.push(call.input);
  JSON.stringify(input, (_key, value) => {
    if (typeof value !== 'string') return value;
    values.push(value.slice(0, MAX_CALL));
    return '';
  });
  return values.join(' ').slice(0, MAX_CALL);
}

/** The prompt, reply, tools and files columns of a message, or undefined when it holds nothing to find. */
function messageColumns(message: MessageIR): string[] | undefined {
  if (message.role !== 'user' && message.role !== 'assistant') return undefined;
  const text: string[] = [];
  const tools: string[] = [];
  const files: string[] = [];
  for (const part of message.parts) {
    if (part.kind === 'text') {
      const typed = message.role === 'user' ? typedText(part.text) : part.text.trim();
      if (typed) text.push(typed);
    } else if (part.kind === 'tool_call') {
      tools.push(callText(part));
      const { read, modified } = callFiles(part);
      files.push(...read, ...modified);
    } else if (part.kind === 'file') {
      files.push(part.path);
    }
  }
  const joined = text.join('\n');
  const columns = [
    message.role === 'user' ? joined : '',
    message.role === 'assistant' ? joined : '',
    tools.join('\n'),
    files.join('\n'),
  ].map((column) => column.slice(0, MAX_TEXT));
  return columns.some(Boolean) ? columns : undefined;
}

/** Readers cannot always tell when a session was last used, its messages can. */
function lastUsed(session: SessionIR): number {
  const last = session.messages.reduce((max, m) => (m.timestamp > max ? m.timestamp : max), 0);
  return Math.trunc(last || session.updatedAt || 0);
}

function firstUsed(session: SessionIR): number {
  const first = session.messages.reduce((min, m) => (m.timestamp > 0 && m.timestamp < min ? m.timestamp : min), Infinity);
  return Math.trunc(first < Infinity ? first : session.createdAt || 0);
}

/** The agent that ran the session, where the tool records it, and those it delegated to. */
function agentNames(session: SessionIR): string[] {
  const own = session.metadata?.agent;
  return [...new Set([...(typeof own === 'string' ? [own] : []), ...delegatedAgents(session)])];
}

/** Rowids of a session's messages. BigInt, as better-sqlite3 binds a number as REAL and FTS5 ignores those. */
function rowRange(id: number): [bigint, bigint] {
  return [BigInt(id * ROWS), BigInt(id * ROWS + ROWS - 1)];
}

function updateOpenIndex(db: Database.Database, options: IndexOptions): IndexResult {
  const { sources = sourceNames(), onError = () => {}, onProgress } = options;
  const result: IndexResult = { indexed: 0, removed: 0, total: 0 };

  const findSession = db.prepare('SELECT id, stamp FROM session WHERE source = ? AND session_id = ?');
  const putSession = db.prepare(
    `INSERT INTO session (source, session_id, stamp, title, created_at, updated_at, cwd, models, agents)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (source, session_id) DO UPDATE SET
       stamp = excluded.stamp, title = excluded.title, created_at = excluded.created_at, updated_at = excluded.updated_at,
       cwd = excluded.cwd, models = excluded.models, agents = excluded.agents
     RETURNING id`,
  );
  const dropSession = db.prepare('DELETE FROM session WHERE id = ?');
  const putMessage = db.prepare(
    'INSERT INTO message (rowid, title, prompt, reply, tools, files) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const dropMessages = db.prepare('DELETE FROM message WHERE rowid BETWEEN ? AND ?');

  const store = db.transaction((source: string, { id, stamp }: SessionStamp, session: SessionIR, rows: string[][]) => {
    const old = findSession.get(source, id) as SessionRow | undefined;
    // Another process indexed it while this one was reading.
    if (old?.stamp === stamp) return;
    const saved = putSession.get(
      source, id, stamp, session.title, firstUsed(session), lastUsed(session), session.cwd ?? null,
      JSON.stringify(sessionModels(session)), JSON.stringify(agentNames(session)),
    );
    const [first, last] = rowRange((saved as SessionRow).id);
    if (old) dropMessages.run(first, last);
    putMessage.run(first, session.title, '', '', '', '');
    let row = first;
    for (const columns of rows) if (row < last) putMessage.run(++row, '', ...columns);
  });
  const remove = db.transaction((id: number) => {
    dropMessages.run(...rowRange(id));
    dropSession.run(id);
  });

  const changed: { source: string; stamp: SessionStamp }[] = [];
  for (const source of new Set(sources)) {
    getReader(source); // an unknown name is the caller's mistake, not a source to skip
    const known = db.prepare('SELECT * FROM session WHERE source = ?').all(source) as SessionRow[];
    let stamps: Map<string, SessionStamp>;
    try {
      stamps = new Map(listStamps(source).map((s) => [s.id, s]));
    } catch (err) {
      onError(`Skipped ${source}: ${(err as Error).message}`);
      continue;
    }
    for (const row of known) {
      const now = stamps.get(row.session_id);
      if (!now) {
        remove.immediate(row.id);
        result.removed++;
      } else if (now.stamp === row.stamp) {
        stamps.delete(row.session_id);
      }
    }
    for (const stamp of stamps.values()) changed.push({ source, stamp });
  }

  changed.forEach(({ source, stamp }, i) => {
    let storing = false;
    try {
      const session = getReader(source).readSession(stamp.id);
      const rows = session.messages.map(messageColumns).filter((r) => r !== undefined);
      storing = true;
      store.immediate(source, stamp, session, rows);
      result.indexed++;
    } catch (err) {
      // A full disk or a lock is about the index. Anything else is one malformed session.
      if (storing && err instanceof Database.SqliteError) throw err;
      onError(`Skipped ${source} session ${stamp.id}: ${(err as Error).message}`);
    }
    onProgress?.(i + 1, changed.length);
  });

  const count = db.prepare('SELECT count(*) FROM session WHERE source = ?').pluck();
  for (const source of new Set(sources)) result.total += count.get(source) as number;
  return result;
}

/** Bring the index up to date. Reads only new and changed sessions, and saves after each one. */
export function updateIndex(options: IndexOptions = {}): IndexResult {
  const db = openIndex();
  try {
    return updateOpenIndex(db, options);
  } finally {
    db.close();
  }
}

export interface IndexedSession {
  source: string;
  sessionId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  cwd?: string;
  models: string[];
  agents: string[];
}

/** Every session in the index as it was last read, without reading any session. */
export function indexedSessions(): IndexedSession[] {
  const db = openIndex();
  try {
    return (db.prepare('SELECT * FROM session').all() as SessionRow[]).map((row) => ({
      source: row.source,
      sessionId: row.session_id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      cwd: row.cwd ?? undefined,
      models: JSON.parse(row.models),
      agents: JSON.parse(row.agents),
    }));
  } finally {
    db.close();
  }
}

/** Terms as an FTS5 expression. Every term is a quoted string, so none of it is read as syntax. */
function anyOf(terms: string[]): string {
  return terms.map((t) => `"${t.replaceAll('\0', ' ').replaceAll('"', '""')}"`).join(' OR ');
}

const isSearchable = (term: string) => /[\p{L}\p{N}]/u.test(term);

interface Concept {
  exact: string[];
  related: string[];
}

/** Each word or "quoted phrase" of a query, with the related words that count as a weaker match. */
function parseQuery(query: string, extraTerms: string[]): Concept[] {
  const terms = [...query.matchAll(/"([^"]*)"|[^\s"]+/g)]
    .map(([text, phrase]) => ({
      text: (phrase ?? text).toLowerCase(),
      word: phrase === undefined ? text.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '') : '',
    }))
    .filter((term) => isSearchable(term.text));
  const telling = terms.filter((term) => !STOPWORDS.has(term.word));
  const unique = new Map((telling.length ? telling : terms).map((term) => [term.word || term.text, term]));

  const concepts: Concept[] = [...unique.values()]
    .slice(0, MAX_CONCEPTS)
    .map(({ text, word }) => ({ exact: [text], related: relatedTerms(word) }));
  const extra = extraTerms.filter(isSearchable);
  if (concepts.length && extra.length) concepts.push({ exact: [], related: extra });
  return concepts;
}

function rank(db: Database.Database, concepts: Concept[], sessions: Map<number, SessionRow>, limit: number) {
  const match = db.prepare(`SELECT rowid, -bm25(message, ${WEIGHTS}) FROM message WHERE message MATCH ?`).raw();
  const matches = (terms: string[]) =>
    (terms.length ? match.all(anyOf(terms)) : []) as [rowid: number, score: number][];
  const best = (rows: [number, number][]) => rows.reduce((max, [, score]) => Math.max(max, score), 0);

  const messages = new Map<number, number>();
  const spread = new Map<number, number>();
  for (const { exact, related } of concepts) {
    const scores = new Map(matches(exact));
    const relatedRows = matches(related);
    // Related words are often rarer than the word itself, which must not make them worth more.
    const cap = scores.size ? Math.min(1, best([...scores]) / best(relatedRows)) : 1;
    for (const [rowid, score] of relatedRows) {
      scores.set(rowid, Math.max(scores.get(rowid) ?? 0, score * cap * RELATED_WEIGHT));
    }

    const bestInSession = new Map<number, number>();
    for (const [rowid, score] of scores) {
      const id = Math.floor(rowid / ROWS);
      if (!sessions.has(id)) continue;
      messages.set(rowid, (messages.get(rowid) ?? 0) + score);
      bestInSession.set(id, Math.max(bestInSession.get(id) ?? 0, score));
    }
    for (const [id, score] of bestInSession) spread.set(id, (spread.get(id) ?? 0) + score);
  }

  const found = new Map<number, { top: number; quote: number; quoteScore: number }>();
  for (const [rowid, score] of messages) {
    const id = Math.floor(rowid / ROWS);
    const hit = found.get(id) ?? { top: 0, quote: rowid, quoteScore: -1 };
    hit.top = Math.max(hit.top, score);
    // The title is shown anyway, so quote a message when one matches.
    const quoteScore = rowid % ROWS === 0 ? 0 : score;
    if (quoteScore > hit.quoteScore) Object.assign(hit, { quote: rowid, quoteScore });
    found.set(id, hit);
  }

  return [...found]
    .map(([id, { top, quote }]) => ({
      session: sessions.get(id)!,
      quote,
      score: top + SPREAD_WEIGHT * spread.get(id)!,
    }))
    .sort((a, b) => b.score - a.score || b.session.updated_at - a.session.updated_at)
    .slice(0, limit);
}

/** Sessions about `query`, best first. Updates the index before looking, unless `refresh` is false. */
export function searchSessions(query: string, filters: SearchFilters = {}): SearchHit[] {
  const concepts = parseQuery(query, filters.extraTerms ?? []);
  if (concepts.length === 0) return [];
  const tagged = filters.tag === undefined ? undefined : sessionsWithTag(filters.tag);
  const sources = new Set(filters.sources ?? sourceNames());

  const db = openIndex();
  try {
    if (filters.refresh !== false) updateOpenIndex(db, filters);
    return db.transaction(() => {
      const sessions = new Map(
        (db.prepare('SELECT * FROM session').all() as SessionRow[])
          .filter((s) => sources.has(s.source) && (!tagged || tagged.has(sessionKey(s.source, s.session_id))))
          .map((s) => [s.id, s]),
      );
      const snippet = db
        .prepare(`SELECT snippet(message, -1, '', '', '…', 24) FROM message WHERE message MATCH ? AND rowid = ?`)
        .pluck();
      const terms = anyOf(concepts.flatMap((c) => [...c.exact, ...c.related]));
      return rank(db, concepts, sessions, filters.limit ?? 20).map(({ session, quote, score }) => ({
        source: session.source,
        sessionId: session.session_id,
        title: session.title,
        updatedAt: session.updated_at,
        cwd: session.cwd ?? undefined,
        score,
        snippet: String(snippet.get(terms, BigInt(quote)) ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim(),
      }));
    })();
  } finally {
    db.close();
  }
}
