import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  getImporter, getReader, getRenderer, importerNames, listAnalyzers, readSessions, registerPlugin, rendererNames, sourceNames,
} from '../src/tools.js';
import type { Plugin } from '../src/plugins/types.js';
import { callFiles } from '../src/ir/files.js';

describe('tool registry', () => {
  it('resolves every built-in and names the choices for an unknown one', () => {
    for (const name of sourceNames()) expect(getReader(name).tool).toBe(name);
    for (const name of importerNames()) expect(getImporter(name).target).toBe(name);
    for (const name of rendererNames()) expect(getRenderer(name).target).toBe(name);
    expect(() => getReader('nope')).toThrow('Use: claude, opencode, codex');
    expect(() => getImporter('nope')).toThrow('Use: claude, opencode, codex');
  });

  it('does not throw when no tool is installed', () => {
    const home = mkdtempSync(join(tmpdir(), 'sp-home-'));
    const before = process.env.HOME;
    process.env.HOME = home;
    try {
      expect([...readSessions(undefined, () => {})]).toEqual([]);
    } finally {
      process.env.HOME = before;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('registerPlugin', () => {
  const reader = (tool: string) => ({ tool, listSessions: () => [], readSession: () => { throw new Error('none'); } });
  const renderer = (target: string, extension = 'txt') => ({ target, extension, render: () => '' });

  it('refuses a taken or malformed name and registers nothing from that plugin', () => {
    const before = [...sourceNames(), ...rendererNames()];
    const bad: [unknown, string][] = [
      [undefined, 'not a plugin object'],
      [{ name: 'Bad Name' }, 'needs a "name"'],
      [{ name: 'empty' }, 'provides no'],
      [{ name: 'p', readers: [reader('fresh'), reader('claude')] }, 'reader "claude" already exists'],
      [{ name: 'p', readers: [reader('fresh'), reader('fresh')] }, 'already exists'],
      [{ name: 'p', readers: [reader('../x')] }, 'needs a "tool"'],
      [{ name: 'p', readers: [{ tool: 'fresh' }] }, 'no listSessions()'],
      [{ name: 'p', readers: [reader('fresh')], renderers: [renderer('json')] }, 'renderer "json" already exists'],
      [{ name: 'p', readers: [reader('fresh')], renderers: [renderer('t', '../x')] }, 'needs an "extension"'],
      [{ name: 'p', importers: [{ target: 'stdout', importSession: () => ({}) }] }, 'importer "stdout" already exists'],
    ];
    for (const [plugin, error] of bad) expect(() => registerPlugin(plugin as Plugin)).toThrow(error);
    expect([...sourceNames(), ...rendererNames()]).toEqual(before);
  });

  it('adds what a plugin provides, once', () => {
    const plugin: Plugin = { name: 'ok', readers: [reader('ok-tool')], analyzers: [{ name: 'count', analyze: () => 1 }] };
    registerPlugin(plugin);
    expect(getReader('ok-tool').tool).toBe('ok-tool');
    expect(listAnalyzers().map((a) => a.name)).toEqual(['count']);
    expect(() => registerPlugin(plugin)).toThrow('already loaded');
  });
});

describe('callFiles', () => {
  const call = (name: string, input: unknown) => callFiles({ kind: 'tool_call', id: '1', name, input });

  it('reads the argument spelling of every tool', () => {
    expect(call('Edit', { file_path: '/a.ts' }).modified).toEqual(['/a.ts']);
    expect(call('read', { filePath: '/b.ts' }).read).toEqual(['/b.ts']);
    expect(call('edit_file_v2', { relativeWorkspacePath: '/c.ts' }).modified).toEqual(['/c.ts']);
    expect(call('read_file_v2', { targetFile: '/d.ts' }).read).toEqual(['/d.ts']);
    expect(call('edit', '{"filePath":"/c.ts"}').modified).toEqual(['/c.ts']);
    expect(call('exec', '{ not json').modified).toEqual([]);
    expect(call('Bash', { command: 'ls' })).toEqual({ read: [], modified: [] });
  });

  it('finds files in a Codex patch, bare or escaped inside an exec script', () => {
    const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: b.ts\n+z\n*** End Patch';
    expect(call('apply_patch', patch).modified).toEqual(['src/a.ts', 'b.ts']);
    expect(call('exec', `tools.apply_patch(${JSON.stringify(patch)})`).modified).toEqual(['src/a.ts', 'b.ts']);
    const windows = '*** Begin Patch\n*** Update File: C:\\repo\\new\\a.ts\n*** End Patch';
    expect(call('apply_patch', windows).modified).toEqual(['C:\\repo\\new\\a.ts']);
    expect(call('exec', `tools.apply_patch(${JSON.stringify(windows)})`).modified).toEqual(['C:\\repo\\new\\a.ts']);
  });

  it('reads arguments recorded as a JSON string', () => {
    expect(call('edit', '{"filePath":"/a.ts"}').modified).toEqual(['/a.ts']);
    expect(call('exec', '{ not json').modified).toEqual([]);
  });
});
