import { posix, win32 } from 'path';
import { callFiles, callInput } from '../ir/files.js';
import { displayTitle } from '../ir/normalize.js';
import type { LoadedSession } from '../tools.js';
import { callPackages, errorTypes, topicWords } from './extract.js';
import type { EdgeType, Graph, GraphEdge, GraphNode, NodeType } from './types.js';

const TOPICS_PER_SESSION = 8;
const TOPIC_CANDIDATES = 50;

/**
 * One line, and copied out of the text it was cut from: V8 substrings keep their whole
 * parent string alive, which here would be every tool output of every session.
 */
function detach(text: string): string {
  return Buffer.from(text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim()).toString();
}

/** Build the graph from sessions read one at a time; none is kept after it was visited. */
export function buildGraph(sessions: Iterable<LoadedSession>): Graph {
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const candidates = new Map<string, [string, number][]>();
  const sessionsWithWord = new Map<string, number>();
  const imports: [session: string, name: string, inProject: string][] = [];
  const localModules = new Set<string>();

  const node = (type: NodeType, key: string, label = key, updatedAt?: number): string => {
    const id = detach(`${type}:${key}`);
    if (!nodes.has(id)) nodes.set(id, { id, type, label: detach(label), degree: 0, updatedAt });
    return id;
  };
  const link = (source: string, target: string, type: EdgeType, weight = 1): void => {
    const key = `${type}\n${source}\n${target}`;
    const edge = edges.get(key);
    if (edge) {
      edge.weight += weight;
      return;
    }
    edges.set(key, { source, target, type, weight });
    nodes.get(source)!.degree++;
    nodes.get(target)!.degree++;
  };

  for (const { tool, summary, session } of sessions) {
    const title = displayTitle({ ...summary, title: session.title || summary.title });
    // The summary's date: the Codex reader stamps the session itself with the time of reading.
    const id = node('session', `${tool}:${session.id}`, title, Math.round(summary.updatedAt));
    if (candidates.has(id)) continue;

    link(id, node('agent', tool), 'ran-in');
    if (session.cwd) link(id, node('directory', session.cwd), 'works-in');

    const models = new Map([session.model, ...session.messages.map((m) => m.model)].map((m) => [m?.id, m?.provider]));
    for (const [model, provider] of models) {
      // The Codex reader only knows the provider and repeats it as the model.
      if (model && model !== '<synthetic>' && model !== provider) link(id, node('model', model), 'used-model');
    }

    const linkFile = (file: string, type: 'read' | 'modified') => {
      const path = /^[a-z]:[\\/]/i.test(session.cwd ?? file) ? win32 : posix;
      const full = session.cwd ? path.resolve(session.cwd, file) : path.normalize(file);
      const fileId = node('file', full);
      const inProject = path.relative(session.cwd ?? '', full);
      if (full.endsWith('.py') && session.cwd && !/^\.\.|site-packages/.test(inProject)) {
        for (const segment of inProject.slice(0, -3).toLowerCase().split(path.sep)) {
          localModules.add(detach(`${session.cwd}\n${segment}`));
        }
      }
      link(id, fileId, type);
      if (!edges.has(`in-directory\n${fileId}\ndirectory:${path.dirname(full)}`)) {
        link(fileId, node('directory', path.dirname(full)), 'in-directory');
      }
    };

    const readCalls = new Set<string>();
    for (const part of session.messages.flatMap((m) => m.parts)) {
      if (part.kind === 'agent' && part.name) link(id, node('agent', part.name), 'delegated-to');
      if (part.kind === 'tool_call') {
        link(id, node('tool', part.name), 'used');
        const files = callFiles(part);
        files.read.forEach((f) => linkFile(f, 'read'));
        files.modified.forEach((f) => linkFile(f, 'modified'));
        if (files.read.length) readCalls.add(part.id);
        const { names, pythonImports } = callPackages(part, files.modified);
        for (const name of names) link(id, node('package', name), 'uses-package');
        for (const name of pythonImports) imports.push([id, detach(name), detach(`${session.cwd}\n${name}`)]);
        const subagent = callInput(part).subagent_type;
        if (typeof subagent === 'string' && subagent) link(id, node('agent', subagent), 'delegated-to');
      }
      // A file that was read may mention any error; only output of something that ran counts.
      if (part.kind === 'tool_result' && part.content && !readCalls.has(part.toolCallId)) {
        for (const name of errorTypes(part.content)) link(id, node('error', name), 'hit-error');
      }
    }

    const words = [...topicWords(session, title)]
      .sort((a, b) => b[1] - a[1])
      .slice(0, TOPIC_CANDIDATES)
      .map(([word, count]): [string, number] => [detach(word), count]);
    candidates.set(id, words);
    for (const [word] of words) sessionsWithWord.set(word, (sessionsWithWord.get(word) ?? 0) + 1);
  }

  // Python's `import api` is no package when sessions of that project touched an `api.py` or `api/*.py`.
  for (const [id, name, inProject] of imports) {
    if (!localModules.has(inProject)) link(id, node('package', name), 'uses-package');
  }

  // Prefer words that set a session apart over those in every session.
  for (const [id, words] of candidates) {
    const score = ([word, count]: [string, number]) =>
      count * Math.log(1 + candidates.size / sessionsWithWord.get(word)!);
    words.sort((a, b) => score(b) - score(a));
    for (const [word, count] of words.slice(0, TOPICS_PER_SESSION)) link(id, node('topic', word), 'about', count);
  }

  return { nodes: [...nodes.values()], edges: [...edges.values()] };
}
