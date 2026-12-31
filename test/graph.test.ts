import { mkdtempSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildGraph } from '../src/graph/build.js';
import { renderGraphJson, renderGraphMl } from '../src/graph/export.js';
import { errorTypes, importedPackages, installedPackages, topicWords } from '../src/graph/extract.js';
import { querySessions, topicClusters } from '../src/graph/query.js';
import { loadGraph, saveGraph } from '../src/graph/store.js';
import type { Graph } from '../src/graph/types.js';
import type { PartIR, SessionIR } from '../src/ir/types.js';
import type { LoadedSession } from '../src/tools.js';

function loaded(id: string, title: string, parts: PartIR[] = [], extra: Partial<SessionIR> = {}): LoadedSession {
  const session: SessionIR = {
    id,
    sourceTool: 'claude',
    title,
    cwd: '/repo',
    createdAt: 1,
    updatedAt: 2,
    messages: [{ id: 'm', role: 'assistant', timestamp: 1, parts, model: { provider: 'x', id: 'opus' } }],
    ...extra,
  };
  return { tool: 'claude', summary: { ...session, tool: 'claude', path: '', model: undefined }, session };
}
const call = (name: string, input: unknown, id = 'c'): PartIR => ({ kind: 'tool_call', id, name, input });
const result = (content: string, toolCallId = 'c'): PartIR => ({ kind: 'tool_result', toolCallId, content });
const edgesOf = (graph: Graph) => graph.edges.map((e) => `${e.source} ${e.type} ${e.target} ${e.weight}`);

describe('buildGraph', () => {
  it('links a session to everything it touched', () => {
    const graph = buildGraph([
      loaded('s1', 'Login', [
        call('Edit', { file_path: '/repo/src/a.ts', new_string: "import React from 'react';" }),
        call('Edit', { file_path: 'src/a.ts', new_string: '' }),
        call('Read', { file_path: '/repo/b.py' }, 'r'),
        result('KeyError: only text in a file', 'r'),
        call('Bash', { command: 'npm install zod' }),
        result('TypeError: x is not a function'),
        call('Agent', { subagent_type: 'Explore' }),
      ]),
    ]);
    const s = 'session:claude:s1';
    expect(edgesOf(graph).sort()).toEqual(
      [
        `${s} ran-in agent:claude 1`,
        `${s} works-in directory:/repo 1`,
        `${s} used-model model:opus 1`,
        `${s} used tool:Edit 2`,
        `${s} used tool:Read 1`,
        `${s} used tool:Bash 1`,
        `${s} used tool:Agent 1`,
        `${s} modified file:/repo/src/a.ts 2`,
        `file:/repo/src/a.ts in-directory directory:/repo/src 1`,
        `${s} read file:/repo/b.py 1`,
        `file:/repo/b.py in-directory directory:/repo 1`,
        `${s} uses-package package:react 1`,
        `${s} uses-package package:zod 1`,
        `${s} hit-error error:TypeError 1`,
        `${s} delegated-to agent:Explore 1`,
        `${s} about topic:login 3`,
      ].sort(),
    );
    expect(graph.nodes.find((n) => n.id === 'directory:/repo')?.degree).toBe(2);
  });

  it('does not take a project module for a package', () => {
    const graph = buildGraph([
      loaded('s1', 'x', [
        call('Write', { file_path: 'main.py', content: 'import fastapi\nfrom api.routes import r\nimport os' }),
        call('Read', { file_path: 'api/routes.py' }),
      ]),
    ]);
    expect(graph.nodes.filter((n) => n.type === 'package').map((n) => n.label)).toEqual(['fastapi']);
  });

  it('hides a project module only from Python imports of that project', () => {
    const graph = buildGraph([
      loaded('s1', 'x', [call('Read', { file_path: '/repo/redis.py' }), call('Bash', { command: 'pip install redis' })]),
      loaded('s2', 'x', [call('Read', { file_path: '/repo/react/openai.py' }), call('Write', { file_path: 'a.ts', content: "import 'react'" })]),
      loaded('s3', 'x', [call('Write', { file_path: 'a.py', content: 'import openai' })], { cwd: '/other' }),
    ]);
    expect(graph.nodes.filter((n) => n.type === 'package').map((n) => n.label)).toEqual(['redis', 'react', 'openai']);
  });

  it('dates sessions by their summary in whole milliseconds, and skips a provider posing as model', () => {
    const s = loaded('s1', 'x', [], { model: { provider: 'openai', id: 'openai' }, messages: [] });
    s.summary.updatedAt = 1234.56;
    s.session.updatedAt = 9999;
    const { nodes } = buildGraph([s]);
    expect(nodes[0].updatedAt).toBe(1235);
    expect(nodes.some((n) => n.type === 'model')).toBe(false);
  });

  it('reads Codex arguments recorded as a JSON string', () => {
    const graph = buildGraph([loaded('s1', 'x', [call('edit', '{"filePath":"a.ts","newString":"import \'zod\'"}'), call('bash', '{"command":"npm i vue"}')])]);
    expect(graph.nodes.map((n) => n.id)).toEqual(expect.arrayContaining(['file:/repo/a.ts', 'package:zod', 'package:vue']));
  });

  it('keeps control characters out of ids and labels', () => {
    const graph = buildGraph([loaded('s1', 'evil \u001b[31mred', [call('Edit', { file_path: '/a\nb\u0007' })])]);
    expect(graph.nodes.filter((n) => /[\u0000-\u001f]/.test(n.id + n.label))).toEqual([]);
  });

  it('survives inputs that are not objects', () => {
    const odd = [call('x', null), call('x', 'text'), call('x', [1]), call('Edit', { file_path: 'a.ts', edits: [null] })];
    expect(() => buildGraph([loaded('s1', 'x', odd)])).not.toThrow();
  });
});

describe('extraction', () => {
  it('reads package names from install commands', () => {
    expect(installedPackages('cd app && npm i -D zod@3 @types/node@^20 "react@>=18" && ls foo')).toEqual([
      'zod',
      '@types/node',
      'react',
    ]);
    expect(installedPackages('pip install -r requirements.txt requests==2.1 ./local 2>/dev/null')).toEqual(['requests']);
    expect(installedPackages('sh -c "pnpm --filter web add axios" later')).toEqual(['axios']);
    expect(installedPackages('go get github.com/spf13/cobra@latest')).toEqual(['github.com/spf13/cobra']);
    expect(installedPackages('tools.exec_command({cmd:"npm install left-pad", timeout:5})')).toEqual(['left-pad']);
    expect(installedPackages('npm install # install all deps')).toEqual([]);
    expect(installedPackages('npm install\necho please run npm install to continue')).toEqual([]);
  });

  it('reads package names from imports, not relative paths, aliases or built-ins', () => {
    const js = `import a from 'lodash/get'; import '@scope/pkg/x'; import './b'; import 'node:fs'; import 'fs'; import '@/c'; require("vue")`;
    expect(importedPackages('a.tsx', js)).toEqual(['lodash', '@scope/pkg', 'vue']);
    expect(importedPackages('a.md', js)).toEqual([]);
  });

  it('reads the class names of printed errors', () => {
    expect(errorTypes('Traceback\nbuiltins.ValueError: bad\nError: plain\ncatch (e: TypeError)')).toEqual(['ValueError']);
    expect(errorTypes('[{"text":"Traceback\\nTypeError: bad"}]')).toEqual(['TypeError']);
  });

  it('takes topics from what the user typed, without code, tags, paths or stopwords', () => {
    const user = (text: string) => ({ id: 'u', role: 'user' as const, timestamp: 1, parts: [{ kind: 'text' as const, text }] });
    const { session } = loaded('s', '', [], {
      messages: [
        user('please fix the caching in src/cache.ts <system-reminder>hidden words</system-reminder> ```secret code```'),
        user('<command-name>/clear</command-name>'),
      ],
    });
    expect([...topicWords(session, 'Caching bug')]).toEqual([
      ['caching', 4],
      ['bug', 3],
    ]);
  });

  it('stays fast on hostile input', () => {
    const start = Date.now();
    errorTypes('A'.repeat(500_000));
    installedPackages('npm ' + '-a b '.repeat(50_000));
    installedPackages(' '.repeat(100_000));
    importedPackages('a.py', 'from ' + 'a'.repeat(200_000));
    topicWords(loaded('s', '<a'.repeat(5000)).session, '<a>'.repeat(5000));
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

describe('querySessions', () => {
  const graph = buildGraph([
    loaded('old', 'one', [call('Edit', { file_path: '/repo/src/a.ts' })], { updatedAt: 10 }),
    loaded('new', 'billing', [call('Read', { file_path: '/repo/src/a.ts' })], { updatedAt: 20 }),
    loaded('other', 'three', [call('bash', { command: 'ls' })], { cwd: '/elsewhere' }),
  ]);
  const ids = (q: string) => querySessions(graph, q).sessions.map((s) => s.node.id.split(':')[2]);

  it('answers which sessions touched a file, newest first', () => {
    expect(ids('file:/repo/src/a.ts')).toEqual(['new', 'old']);
    expect(ids('file:src/a.ts')).toEqual(['new', 'old']);
    expect(ids('file:c/a.ts')).toEqual([]);
    expect(querySessions(graph, 'file:a.ts').sessions[0].via).toEqual(['read']);
  });

  it('answers for tools, topics and everything below a directory', () => {
    expect(ids('tool:BASH')).toEqual(['other']);
    expect(ids('topic:billing')).toEqual(['new']);
    expect(ids('directory:repo').sort()).toEqual(['new', 'old']);
    expect(ids('directory:/repo/src').sort()).toEqual(['new', 'old']);
    expect(ids('directory:/').length).toBe(3);
    expect(ids('directory:/rep')).toEqual([]);
  });

  it('rejects a query without a known type', () => {
    expect(() => querySessions(graph, 'a.ts')).toThrow('Invalid query');
    expect(() => querySessions(graph, 'nope:a')).toThrow('Invalid query');
  });
});

it('topicClusters groups topics that share sessions', () => {
  const graph = buildGraph([
    loaded('1', 'login jwt cookies'),
    loaded('2', 'login jwt cookies'),
    loaded('3', 'login jwt'),
    loaded('4', 'charts canvas'),
    loaded('5', 'charts canvas'),
    loaded('6', 'lonely words'),
  ]);
  const clusters = topicClusters(graph).map((c) => [c.topics.sort().join(' '), c.sessions.length]);
  expect(clusters.sort()).toEqual([
    ['canvas charts', 2],
    ['cookies jwt login', 2],
  ]);
});

describe('saving and exporting', () => {
  const graph = buildGraph([loaded('s1', `<b>"Tom" & 'Co'`, [call('Edit', { file_path: '/a&<b>".ts' })])]);

  it('round-trips through SQLite, replaces the previous graph and is private', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-graph-'));
    try {
      const path = join(dir, 'new', 'graph.db');
      expect(loadGraph(path)).toBeUndefined();
      writeFileSync(join(dir, 'empty.db'), '');
      expect(loadGraph(join(dir, 'empty.db'))).toBeUndefined();
      saveGraph(buildGraph([loaded('gone', 'gone')]), ['codex'], path);
      saveGraph(graph, ['claude'], path);
      const saved = loadGraph(path)!;
      expect(saved.sources).toEqual(['claude']);
      expect(saved.nodes).toEqual(graph.nodes.map((n) => JSON.parse(JSON.stringify(n))));
      expect(saved.edges).toEqual(graph.edges);
      if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);

      const broken = { nodes: [graph.nodes[0], graph.nodes[0]], edges: [] };
      expect(() => saveGraph(broken, [], path)).toThrow();
      expect(loadGraph(path)!.nodes).toHaveLength(graph.nodes.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exports JSON and escaped GraphML', () => {
    expect(JSON.parse(renderGraphJson(graph)).nodes).toHaveLength(graph.nodes.length);
    const xml = renderGraphMl(graph);
    expect(xml).toContain('<node id="file:/a&amp;&lt;b&gt;&quot;.ts">');
    expect(xml).not.toContain('<b>');
    expect(xml.match(/<edge /g)).toHaveLength(graph.edges.length);
  });
});
