import { createHash } from 'crypto';
import { ClaudeReader } from './readers/claude.js';
import { OpenCodeReader } from './readers/opencode.js';
import { CodexReader } from './readers/codex.js';
import type { Reader, SessionSummary } from './readers/types.js';
import { ClaudeImporter } from './importers/claude.js';
import { OpenCodeImporter } from './importers/opencode.js';
import { CodexImporter } from './importers/codex.js';
import type { Importer } from './importers/types.js';
import type { SessionIR } from './ir/types.js';
import { CursorReader } from './readers/cursor.js';
import { renderJson } from './render/json.js';
import { renderMarkdown } from './render/markdown.js';
import { renderSeed } from './render/seeds.js';
import type { SeedTarget } from './render/seeds.js';
import type { Analyzer, Plugin, Renderer } from './plugins/types.js';

const readers = new Map<string, () => Reader>([
  ['claude', () => new ClaudeReader()],
  ['opencode', () => new OpenCodeReader()],
  ['codex', () => new CodexReader()],
  ['cursor', () => new CursorReader()],
]);

const importers = new Map<string, () => Importer>([
  ['claude', () => new ClaudeImporter()],
  ['opencode', () => new OpenCodeImporter()],
  ['codex', () => new CodexImporter()],
]);

const builtInSources = new Set(readers.keys());

/**
 * The part of an output file name that identifies the session. Built-in ids are
 * told apart by their start, except those created within milliseconds of each
 * other: `full` keeps all of it. A plugin's can be anything, so they carry a hash.
 */
export function fileId(session: SessionIR, full = false): string {
  if (builtInSources.has(session.sourceTool)) return full ? session.id : session.id.slice(0, 12);
  return `${session.id.slice(0, 40)}_${createHash('sha256').update(session.id).digest('hex').slice(0, 8)}`;
}

const seed = (target: SeedTarget): [string, Renderer] => [
  target,
  { target, extension: 'seed.md', render: (session) => renderSeed(session, target) },
];

const renderers = new Map<string, Renderer>([
  ['json', { target: 'json', extension: 'session.json', render: renderJson }],
  ['markdown', { target: 'markdown', extension: 'md', render: renderMarkdown }],
  seed('opencode'),
  seed('claude'),
  seed('codex'),
  seed('generic'),
]);

const analyzers = new Map<string, Analyzer>();
const pluginNames = new Set<string>();

function lookup<T>(map: Map<string, T>, kind: string, name: string): T {
  const found = map.get(name);
  if (!found) throw new Error(`Unknown ${kind}: ${name}. Use: ${[...map.keys()].join(', ') || '(none installed)'}`);
  return found;
}

export const sourceNames = (): string[] => [...readers.keys()];
export const importerNames = (): string[] => [...importers.keys()];
export const rendererNames = (): string[] => [...renderers.keys()];
export const listAnalyzers = (): Analyzer[] => [...analyzers.values()];

export const getReader = (source: string): Reader => lookup(readers, 'source', source)();
export const getImporter = (target: string): Importer => lookup(importers, 'import target', target)();
export const getRenderer = (target: string): Renderer => lookup(renderers, 'target', target);
export const getAnalyzer = (name: string): Analyzer => lookup(analyzers, 'analyzer', name);

const NAME = /^[a-z0-9][a-z0-9_-]*$/;
const EXTENSION = /^\w+(\.\w+)*$/;

/**
 * Add everything a plugin provides, or nothing: it is all checked before any of
 * it is registered. A name already taken, built-in or not, is an error.
 */
export function registerPlugin(plugin: Plugin): void {
  if (!plugin || typeof plugin !== 'object') throw new Error('the default export is not a plugin object');
  if (typeof plugin.name !== 'string' || !NAME.test(plugin.name)) {
    throw new Error('the plugin needs a "name" of lowercase letters, digits, "-" and "_"');
  }
  if (pluginNames.has(plugin.name)) throw new Error(`a plugin named "${plugin.name}" is already loaded`);

  const add: (() => void)[] = [];
  const collect = <T>(
    items: T[] | undefined,
    kind: string,
    nameKey: keyof T & string,
    methods: (keyof T & string)[],
    taken: Iterable<string>,
    register: (name: string, item: T) => void,
  ): void => {
    if (items === undefined) return;
    if (!Array.isArray(items)) throw new Error(`"${kind}s" must be an array`);
    const names = new Set(taken);
    for (const item of items) {
      const name = item?.[nameKey] as unknown;
      if (typeof name !== 'string' || !NAME.test(name)) {
        throw new Error(`a ${kind} needs a "${nameKey}" of lowercase letters, digits, "-" and "_"`);
      }
      for (const method of methods) {
        if (typeof item[method] !== 'function') throw new Error(`${kind} "${name}" has no ${method}()`);
      }
      if (names.has(name)) throw new Error(`${kind} "${name}" already exists`);
      names.add(name);
      add.push(() => register(name, item));
    }
  };

  collect(plugin.readers, 'reader', 'tool', ['listSessions', 'readSession'], readers.keys(), (n, r) => readers.set(n, () => r));
  // `plan --to` takes these two next to the importers.
  collect(plugin.importers, 'importer', 'target', ['importSession'], [...importers.keys(), 'markdown', 'stdout'], (n, i) => importers.set(n, () => i));
  collect(plugin.renderers, 'renderer', 'target', ['render'], renderers.keys(), (n, r) => renderers.set(n, r));
  collect(plugin.analyzers, 'analyzer', 'name', ['analyze'], analyzers.keys(), (n, a) => analyzers.set(n, a));
  for (const r of plugin.renderers ?? []) {
    if (typeof r.extension !== 'string' || !EXTENSION.test(r.extension)) {
      throw new Error(`renderer "${r.target}" needs an "extension" such as "html"`);
    }
  }
  if (!add.length) throw new Error('the plugin provides no readers, importers, renderers or analyzers');

  add.forEach((register) => register());
  pluginNames.add(plugin.name);
}

export interface LoadedSession {
  tool: string;
  summary: SessionSummary;
  session: SessionIR;
}

/**
 * Read sessions one at a time across tools. A tool that is not installed or a
 * session that cannot be read is reported and skipped, not fatal. `accept` leaves
 * sessions out before they are read.
 */
export function* readSessions(
  tools: string[] = sourceNames(),
  onError: (message: string) => void = (m) => console.error(m),
  accept: (summary: SessionSummary) => boolean = () => true,
): Generator<LoadedSession> {
  for (const tool of tools) {
    const reader = getReader(tool);
    let summaries: SessionSummary[];
    try {
      summaries = reader.listSessions();
    } catch (err) {
      onError(`Skipped ${tool}: ${(err as Error).message}`);
      continue;
    }
    for (const summary of summaries) {
      if (!accept(summary)) continue;
      let session: SessionIR;
      try {
        session = reader.readSession(summary.id);
      } catch (err) {
        onError(`Skipped ${tool} session ${summary.id}: ${(err as Error).message}`);
        continue;
      }
      yield { tool, summary, session };
    }
  }
}
