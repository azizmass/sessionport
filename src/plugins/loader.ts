import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { sessionportDir } from '../paths.js';
import { registerPlugin } from '../tools.js';
import type { Plugin } from './types.js';

export interface PluginRecord {
  /** File name, or npm package name, inside the plugins directory. */
  source: string;
  kind: 'file' | 'package';
  /** Set once the plugin has loaded. */
  plugin?: Plugin;
  error?: string;
}

const LOAD_TIMEOUT_MS = 5000;

// A registry name with an optional version or tag. Paths, URLs, git specs and
// anything npm could read as an option do not match.
const PACKAGE_SPEC = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@[\w^~][\w.+-]*)?$/;

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function pluginsDir(): string {
  return join(sessionportDir(), 'plugins');
}

const manifestPath = (): string => join(pluginsDir(), 'package.json');

// A package has to be imported from a module inside the plugins directory for
// Node to resolve it from the node_modules there.
const importerPath = (): string => join(pluginsDir(), '.import.mjs');

function pluginFiles(): string[] {
  if (!existsSync(pluginsDir())) return [];
  return readdirSync(pluginsDir()).filter((f) => /^[^.].*\.m?js$/.test(f)).sort();
}

function installedPackages(): string[] {
  if (!existsSync(manifestPath())) return [];
  return Object.keys(JSON.parse(readFileSync(manifestPath(), 'utf-8')).dependencies ?? {}).sort();
}

/** Everything in the plugins directory, not imported yet. A listing that fails becomes a record with its error. */
function discover(): PluginRecord[] {
  const find = (kind: PluginRecord['kind'], from: string, list: () => string[]): PluginRecord[] => {
    try {
      return list().map((source) => ({ source, kind }));
    } catch (err) {
      return [{ source: from, kind, error: message(err) }];
    }
  };
  return [...find('file', pluginsDir(), pluginFiles), ...find('package', manifestPath(), installedPackages)];
}

async function importPlugin({ source, kind }: PluginRecord): Promise<Plugin> {
  if (kind === 'file') return (await import(pathToFileURL(join(pluginsDir(), source)).href)).default;
  const { load } = await import(pathToFileURL(importerPath()).href);
  return (await load(source)).default;
}

/** The timer also keeps Node alive: a top-level await that never settles would otherwise end the process. */
async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`did not load within ${LOAD_TIMEOUT_MS / 1000} s`)), LOAD_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

let loaded: PluginRecord[] = [];

/** What the last loadPlugins() found, working or not. */
export const loadedPlugins = (): PluginRecord[] => loaded;

/** Import and register every plugin. One that fails carries its error instead of throwing. */
export async function loadPlugins(): Promise<PluginRecord[]> {
  const records = discover();
  const found = records.filter((r) => !r.error);
  const imported = await Promise.allSettled(found.map((r) => withTimeout(importPlugin(r))));
  // Registered in listing order, so which of two clashing plugins wins does not depend on timing.
  found.forEach((record, i) => {
    const result = imported[i];
    try {
      if (result.status === 'rejected') throw result.reason;
      registerPlugin(result.value);
      record.plugin = result.value;
    } catch (err) {
      record.error = message(err);
    }
  });
  loaded = records;
  return loaded;
}

function npm(command: 'install' | 'uninstall', spec: string): void {
  // Options go before `--`: after it npm takes them for package names. Those after
  // the first undo settings in a user's .npmrc that would put the package elsewhere.
  const options = [
    '--ignore-scripts', '--no-global', '--location=project', '--save-prod', '--no-save-dev', '--no-dry-run',
    '--no-audit', '--no-fund', '--prefix', pluginsDir(),
  ];
  execFileSync('npm', [command, ...options, '--', spec], {
    cwd: pluginsDir(),
    stdio: ['ignore', 'inherit', 'inherit'],
  });
}

/**
 * Install or update a plugin from npm, then load what is there. Throws when npm
 * fails; a package that is no plugin comes back with an error. Call it before
 * loadPlugins(): Node cannot import a second version of a module it already holds.
 */
export async function installPlugin(spec: string): Promise<PluginRecord> {
  const source = PACKAGE_SPEC.exec(spec)?.[1];
  if (!source) throw new Error(`Not an npm package name: ${spec}`);

  mkdirSync(pluginsDir(), { recursive: true });
  if (!existsSync(manifestPath())) {
    writeFileSync(manifestPath(), JSON.stringify({ private: true, type: 'module' }, null, 2) + '\n');
  }
  writeFileSync(importerPath(), 'export const load = (name) => import(name);\n');
  npm('install', spec);

  const record = (await loadPlugins()).find((r) => r.kind === 'package' && r.source === source);
  if (!record) throw new Error(`npm did not add ${source} to ${pluginsDir()}. Check your npm configuration.`);
  return record;
}

/**
 * Remove a plugin by file name, package name or its own name. A package is
 * uninstalled; a file may be the only copy, so it is renamed out of the way and
 * the new path returned.
 */
export async function removePlugin(name: string): Promise<string | undefined> {
  // Its own name is only known by importing it, so that comes last: a plugin that
  // breaks the process when imported can still be removed by its file or package name.
  const record =
    discover().find((r) => r.source === name && !r.error) ??
    (await loadPlugins()).find((r) => r.plugin?.name === name);
  if (!record) throw new Error(`No plugin named ${name}. See: sessionport plugin list`);

  if (record.kind === 'package') {
    npm('uninstall', record.source);
    return undefined;
  }
  const from = join(pluginsDir(), record.source);
  let to = `${from}.removed`;
  for (let n = 1; existsSync(to); n++) to = `${from}.removed-${n}`;
  renameSync(from, to);
  return to;
}
