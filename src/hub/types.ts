import type { Block } from './markdown.js';

export interface SessionRef {
  tool: string;
  id: string;
}

export interface HubSession extends SessionRef {
  title: string;
  createdAt: number;
  updatedAt: number;
  cwd?: string;
  models: string[];
  agents: string[];
}

export interface ListedSession extends HubSession {
  tags: string[];
  /** Where the search text was found. */
  snippet?: string;
}

/** GET /api/state */
export interface HubState {
  allowWrite: boolean;
  /** Changes when the list of sessions or their tags did. */
  revision: number;
  tools: { name: string; count: number }[];
  models: { name: string; count: number }[];
  agents: { name: string; count: number }[];
  tags: { name: string; count: number }[];
  /** Export formats, plugin renderers included. */
  formats: string[];
  /** Tools a session can be imported into. */
  importers: string[];
  /** Tools whose sessions can be deleted. */
  deletable: string[];
  index: {
    running: boolean;
    done: number;
    total: number;
    /** Sessions or tools that could not be read. */
    errors: string[];
  };
}

/** GET /api/sessions?q=&tool=&model=&agent=&tag=&from=&to=&offset=&limit= (from, to: epoch ms, inclusive) */
export interface SessionPage {
  revision: number;
  total: number;
  items: ListedSession[];
}

/** GET /api/preview?tool=&id= */
export interface Preview {
  title: string;
  blocks: Block[];
  /** Characters of markdown in the session, and how many of them are in `blocks`. */
  size: number;
  shown: number;
}

/** POST /api/export { sessions, to }: one session gives its file, several a tar. Fetch `url` once to download it. */
export interface ExportResult {
  url: string;
  name: string;
  exported: number;
  failed: Failure[];
}

/** POST /api/import { tool, id, target, mode: 'as-is' | 'compacted' } */
export interface ImportOutcome {
  target: string;
  sessionId?: string;
  messageCount: number;
  /** Shell command that continues the new session. */
  command?: string;
}

export interface Failure extends SessionRef {
  error: string;
}

/** POST /api/delete { sessions, confirm: <number of sessions> } */
export interface DeleteResult {
  /** `trash` is the name to restore it by. */
  deleted: (SessionRef & { trash: string })[];
  failed: Failure[];
  /** Folder the deleted sessions were moved to. */
  trashDir: string;
}

/** POST /api/restore { trash: string[] } */
export interface RestoreResult {
  restored: SessionRef[];
  failed: { trash: string; error: string }[];
}

/** POST /api/tags { tool, id, add: string[], remove: string[] } */
export interface TagResult {
  tags: string[];
}
