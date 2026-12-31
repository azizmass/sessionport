import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getImporter, getReader, readSessions, sourceNames } from '../src/tools.js';
import { callFiles } from '../src/ir/files.js';

describe('tool registry', () => {
  it('resolves every built-in and names the choices for an unknown one', () => {
    for (const name of sourceNames()) {
      expect(getReader(name).tool).toBe(name);
      expect(getImporter(name).target).toBe(name);
    }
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

describe('callFiles', () => {
  const call = (name: string, input: unknown) => callFiles({ kind: 'tool_call', id: '1', name, input });

  it('reads both argument spellings', () => {
    expect(call('Edit', { file_path: '/a.ts' }).modified).toEqual(['/a.ts']);
    expect(call('read', { filePath: '/b.ts' }).read).toEqual(['/b.ts']);
    expect(call('Bash', { command: 'ls' })).toEqual({ read: [], modified: [] });
  });

  it('finds files in a Codex patch, bare or escaped inside an exec script', () => {
    const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: b.ts\n+z\n*** End Patch';
    expect(call('apply_patch', patch).modified).toEqual(['src/a.ts', 'b.ts']);
    expect(call('exec', `tools.apply_patch(${JSON.stringify(patch)})`).modified).toEqual(['src/a.ts', 'b.ts']);
  });
});
