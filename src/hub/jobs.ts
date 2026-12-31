import { createHash } from 'crypto';
import { closeSync, openSync, rmSync, writeSync } from 'fs';
import { activationCommand } from '../cli/activate.js';
import { rememberImport } from '../cli/run.js';
import { displayTitle } from '../ir/normalize.js';
import { loadPlugins } from '../plugins/loader.js';
import { compactSession } from '../render/compact.js';
import { renderMarkdown } from '../render/markdown.js';
import { indexedSessions, searchSessions, updateIndex } from '../search.js';
import { addTags, allTags, getTags, removeTags } from '../tags/store.js';
import { getImporter, getReader, getRenderer, sourceNames } from '../tools.js';
import { parseMarkdown } from './markdown.js';
import { TAR_END, tarEntry } from './tar.js';
import { restoreSession, trashDir, trashSession } from './trash.js';
import type { DeleteResult, ExportResult, HubSession, ImportOutcome, Preview, RestoreResult, SessionRef, TagResult } from './types.js';

/**
 * Entry point of the hub's child processes. Readers and SQLite are synchronous and one
 * session can take seconds, so none of it runs in the process that answers requests.
 */

export interface Progress {
  done: number;
  total: number;
}

export interface Catalog {
  sessions: HubSession[];
  tags: [key: string, tags: string[]][];
}

export interface SearchMatch extends SessionRef {
  snippet: string;
}

/** Characters of markdown a preview holds. */
const PREVIEW_CHARS = 200_000;
const MAX_ERRORS = 100;

const jobs = {
  /** What the index holds. */
  catalog(_args: object): Catalog {
    const sources = new Set(sourceNames());
    const sessions = indexedSessions()
      .filter((s) => sources.has(s.source))
      .map(({ source, sessionId, ...rest }) => ({ tool: source, id: sessionId, ...rest }));
    return { sessions, tags: [...allTags()] };
  },

  /** What a tool itself lists. Its sessions are not read, so their agents and folder are unknown. */
  list({ tool }: { tool: string }): HubSession[] {
    return getReader(tool)
      .listSessions()
      .map(({ id, createdAt, updatedAt, model, ...s }) => ({
        tool, id, createdAt, updatedAt,
        title: displayTitle({ ...s, updatedAt }),
        models: model ? [model] : [],
        agents: [],
      }));
  },

  /** `send` is for small messages only: a large one stays in the pipe until this synchronous job has ended. */
  scan(_args: object, send: (progress: Progress) => void): { errors: string[] } {
    const errors: string[] = [];
    let sentAt = 0;
    updateIndex({
      onError: (message) => {
        if (errors.length < MAX_ERRORS) errors.push(message);
      },
      onProgress: (done, total) => {
        if (Date.now() - sentAt < 1000) return;
        sentAt = Date.now();
        send({ done, total });
      },
    });
    return { errors };
  },

  search({ query }: { query: string }): SearchMatch[] {
    return searchSessions(query, { refresh: false, limit: Infinity }).map(({ source, sessionId, snippet }) => ({
      tool: source,
      id: sessionId,
      snippet,
    }));
  },

  preview({ tool, id }: SessionRef): Preview {
    const session = getReader(tool).readSession(id);
    const text = renderMarkdown(compactSession(session), { compacted: true });
    const shown = text.slice(0, PREVIEW_CHARS);
    return { title: session.title, blocks: parseMarkdown(shown), size: text.length, shown: shown.length };
  },

  /** Writes to `path`: the file itself for one session, a tar for several. */
  export({ sessions, to, path }: { sessions: SessionRef[]; to: string; path: string }): Omit<ExportResult, 'url'> {
    const renderer = getRenderer(to);
    const suffix = to === 'json' || to === 'markdown' ? '' : `_to_${to}`;
    const single = sessions.length === 1;
    const failed: ExportResult['failed'] = [];
    let name = '';
    const file = openSync(path, 'wx', 0o600);
    const write = (data: Buffer) => {
      for (let at = 0; at < data.length; ) at += writeSync(file, data, at);
    };
    try {
      for (const { tool, id } of sessions) {
        try {
          const session = getReader(tool).readSession(id);
          const content: unknown = renderer.render(session, { compacted: false });
          if (typeof content !== 'string') throw new Error(`Renderer "${to}" did not return text`);
          name = `${fileName(tool, id)}${suffix}.${renderer.extension}`;
          const data = Buffer.from(content);
          for (const chunk of single ? [data] : tarEntry(name, data, session.updatedAt)) write(chunk);
        } catch (err) {
          if (single) throw err;
          failed.push({ tool, id, error: (err as Error).message });
        }
      }
      if (failed.length === sessions.length) throw new Error(`None could be exported: ${failed[0].error}`);
      if (failed.length) {
        const text = failed.map((f) => `${f.tool} ${f.id}: ${f.error}\n`).join('');
        for (const chunk of tarEntry('FAILED.txt', Buffer.from(text), Date.now())) write(chunk);
      }
      if (!single) write(TAR_END);
    } catch (err) {
      rmSync(path, { force: true });
      throw err;
    } finally {
      closeSync(file);
    }
    if (!single) name = `sessionport_${sessions.length}_sessions.tar`;
    return { name, exported: sessions.length - failed.length, failed };
  },

  import({ tool, id, target, mode }: SessionRef & { target: string; mode: string }): ImportOutcome {
    const session = getReader(tool).readSession(id);
    const result = getImporter(target).importSession(mode === 'compacted' ? compactSession(session) : session);
    rememberImport({ tool, id, session }, mode, result);
    const { sessionId, messageCount } = result;
    return { target, sessionId, messageCount, command: activationCommand(target, result) };
  },

  delete({ sessions }: { sessions: SessionRef[] }): DeleteResult {
    const result: DeleteResult = { deleted: [], failed: [], trashDir: trashDir() };
    for (const { tool, id } of sessions) {
      try {
        result.deleted.push({ tool, id, trash: trashSession(tool, id) });
      } catch (err) {
        result.failed.push({ tool, id, error: (err as Error).message });
      }
    }
    return result;
  },

  restore({ trash }: { trash: string[] }): RestoreResult {
    const result: RestoreResult = { restored: [], failed: [] };
    for (const name of trash) {
      try {
        result.restored.push(restoreSession(name));
      } catch (err) {
        result.failed.push({ trash: name, error: (err as Error).message });
      }
    }
    return result;
  },

  tags({ tool, id, add, remove }: SessionRef & { add: string[]; remove: string[] }): TagResult {
    if (add.length) addTags(tool, id, add);
    if (remove.length) removeTags(tool, id, remove);
    return { tags: getTags(tool, id).map((t) => t.tag) };
  },
};

export type Jobs = typeof jobs;

/** Unique per id: a shortened or cleaned one carries a hash of the original. */
function fileName(tool: string, id: string): string {
  const safe = id.replace(/[^\w-]/g, '_');
  if (safe === id && id.length <= 60) return `${tool.slice(0, 20)}_${id}`;
  return `${tool.slice(0, 20)}_${safe.slice(0, 40)}_${createHash('sha256').update(id).digest('hex').slice(0, 8)}`;
}

if (process.send) {
  const send = process.send.bind(process);
  // These reach every process of the terminal. The hub decides when this one ends, and
  // a deletion that is running ends first.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => {});
  process.on('disconnect', () => process.exit());
  const ready = loadPlugins();
  process.on('message', async ({ name, args }: { name: keyof Jobs; args: never }) => {
    try {
      await ready;
      send({ result: await jobs[name](args, (news: unknown) => send({ news })) });
    } catch (err) {
      send({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
