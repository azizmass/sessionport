import { spawn } from 'child_process';
import { writeFileSync } from 'fs';
import { extname, join, resolve } from 'path';
import type { Command } from 'commander';
import { buildGraph } from '../graph/build.js';
import { renderGraphJson, renderGraphMl } from '../graph/export.js';
import { renderGraphHtml } from '../graph/html.js';
import { querySessions, topicClusters } from '../graph/query.js';
import { loadGraph, saveGraph } from '../graph/store.js';
import type { Graph } from '../graph/types.js';
import { formatSessionTime } from '../ir/normalize.js';
import { graphDbPath, sessionportDir } from '../paths.js';
import { getReader, readSessions, sourceNames } from '../tools.js';

const FORMATS = new Map<string, (graph: Graph) => string>([
  ['html', renderGraphHtml],
  ['json', renderGraphJson],
  ['graphml', renderGraphMl],
]);
const MAX_ROWS = 30;

interface GraphOptions {
  source?: string;
  open?: boolean;
  format?: string;
  out?: string;
  query?: string;
  clusters?: boolean;
}

function build(sources: string[]): Graph {
  const graph = buildGraph(readSessions(sources));
  // An empty result is a missing tool or an unreadable store, no reason to drop a good graph.
  if (graph.nodes.length === 0) throw new Error(`No sessions found for ${sources.join(', ')}.`);
  saveGraph(graph, sources);
  return graph;
}

function printSummary(graph: Graph): void {
  const byType = new Map<string, number>();
  for (const n of graph.nodes) byType.set(n.type, (byType.get(n.type) ?? 0) + 1);
  console.log(`Graph: ${graph.nodes.length} nodes, ${graph.edges.length} edges`);
  for (const [type, count] of byType) {
    const top = graph.nodes
      .filter((n) => n.type === type)
      .sort((a, b) => b.degree - a.degree)
      .slice(0, 3);
    const examples = type === 'session' ? '' : `  ${top.map((n) => `${n.label} (${n.degree})`).join(', ')}`;
    console.log(`  ${type.padEnd(10)}${String(count).padStart(7)}${examples}`);
  }
  console.log(`Saved: ${graphDbPath()}`);
}

function printQuery(graph: Graph, query: string): void {
  const { matches, sessions } = querySessions(graph, query);
  if (matches.length === 0) {
    console.log(`Nothing in the graph matches ${query}.`);
    return;
  }
  for (const n of matches.slice(0, MAX_ROWS)) console.log(`${n.type} ${n.label}`);
  if (matches.length > MAX_ROWS) console.log(`... and ${matches.length - MAX_ROWS} more matches`);
  console.log(`\n${sessions.length} session(s):`);
  for (const { node, via } of sessions) {
    const [, tool, id] = /^session:(\w+):(.*)$/s.exec(node.id)!;
    console.log(`  ${tool.padEnd(9)}${id.padEnd(37)} ${formatSessionTime(node.updatedAt)}  ${node.label}  [${via.join(', ')}]`);
  }
}

function printClusters(graph: Graph): void {
  const clusters = topicClusters(graph);
  if (clusters.length === 0) {
    console.log('No topics occur together in two or more sessions.');
    return;
  }
  for (const { topics, sessions } of clusters.slice(0, MAX_ROWS)) {
    console.log(`${String(sessions.length).padStart(5)} sessions  ${topics.join(', ')}`);
  }
  if (clusters.length > MAX_ROWS) console.log(`... and ${clusters.length - MAX_ROWS} more clusters`);
}

function writePrivate(path: string, content: string): void {
  writeFileSync(path, content, { encoding: 'utf-8', mode: 0o600 });
  console.log(`Written: ${path}`);
}

/** Open a file or an address in the default application. */
export function openFile(path: string): void {
  const opener = { darwin: 'open', win32: 'explorer.exe' }[process.platform as string] ?? 'xdg-open';
  const child = spawn(opener, [path], { detached: true, stdio: 'ignore' });
  child.on('error', () => {
    console.error(`Could not start ${opener}. Open it yourself: ${path}`);
    process.exitCode = 1;
  });
  child.unref();
}

export function registerGraph(program: Command): void {
  program
    .command('graph')
    .description('Build a knowledge graph of files, tools, topics, packages and errors across all sessions')
    .option('-s, --source <tool>', `Only sessions from one tool: ${sourceNames().join(', ')}`)
    .option('--open', 'Open the interactive graph in the browser')
    .option('-f, --format <format>', `Export as ${[...FORMATS.keys()].join(', ')}`)
    .option('-o, --out <file>', 'File to export to (default: ./sessionport-graph.<format>)')
    .option('--query <type:value>', 'List the sessions touching a node, e.g. file:src/a.ts, topic:auth, tool:bash')
    .option('--clusters', 'List topics that occur together')
    .action((options: GraphOptions) => {
      try {
        const format = options.format ?? (options.out && extname(options.out).slice(1).toLowerCase());
        const render = format === undefined ? undefined : FORMATS.get(format);
        if (format !== undefined && !render) {
          throw new Error(`Unknown format: ${format || options.out}. Use: ${[...FORMATS.keys()].join(', ')}`);
        }
        if (options.source) getReader(options.source);

        // Questions are answered from the saved graph; everything else rebuilds it.
        const asking = options.query !== undefined || options.clusters;
        const saved = asking && !options.source ? loadGraph() : undefined;
        if (saved) {
          console.error(
            `Using the graph built ${formatSessionTime(saved.builtAt)} from ${saved.sources.join(', ')}. ` +
              'Run `sessionport graph` to refresh it.\n',
          );
        }
        const graph = saved ?? build(options.source ? [options.source] : sourceNames());

        if (options.query !== undefined) printQuery(graph, options.query);
        if (options.clusters) printClusters(graph);
        if (!asking) printSummary(graph);
        if (render) writePrivate(resolve(options.out ?? `sessionport-graph.${format}`), render(graph));
        if (options.open) {
          const path = join(sessionportDir(), 'graph.html');
          writePrivate(path, renderGraphHtml(graph));
          openFile(path);
        }
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exitCode = 1;
      }
    });
}
