import type { EdgeType, Graph, GraphNode } from './types.js';

export interface QueryResult {
  /** Nodes the query matched, e.g. every `auth.ts` for `file:auth.ts`, or a directory and those below it. */
  matches: GraphNode[];
  /** Sessions touching any of them, newest first. */
  sessions: { node: GraphNode; via: EdgeType[] }[];
}

/**
 * Sessions touching a node: `file:src/a.ts` (any trailing part of the path), `directory:/repo/src`
 * (with everything below it), `topic:auth`, `tool:bash`, `package:react`, ... Case is ignored.
 */
export function querySessions(graph: Graph, query: string): QueryResult {
  const [, type, raw] = /^(\w+):(.+)$/s.exec(query.trim()) ?? [];
  const types = new Set<string>(['file', 'directory', 'tool', 'topic', 'agent', 'model', 'package', 'error']);
  if (!types.has(type)) {
    throw new Error(`Invalid query "${query}". Use <type>:<value> with a type of ${[...types].join(', ')}`);
  }

  const isPath = type === 'file' || type === 'directory';
  const clean = (s: string) => (isPath ? s.replace(/\\/g, '/') : s).toLowerCase();
  const wanted = isPath ? clean(raw).replace(/^\.\//, '').replace(/\/+$/, '') : clean(raw);
  const absolute = /^(?:\/|[a-z]:)/.test(clean(raw));
  const touches = (n: GraphNode): boolean => {
    const key = clean(n.label);
    if (type === 'directory') {
      if (n.type !== 'directory' && n.type !== 'file') return false;
      const path = n.type === 'file' ? key : key.replace(/\/*$/, '/');
      return absolute ? path.startsWith(`${wanted}/`) : `/${path}`.includes(`/${wanted}/`);
    }
    return n.type === type && (key === wanted || (isPath && !absolute && key.endsWith(`/${wanted}`)));
  };
  const touched = graph.nodes.filter(touches);
  const targets = new Set(touched.map((n) => n.id));
  const matches = touched.filter((n) => n.type === type);

  const via = new Map<string, Set<EdgeType>>();
  for (const e of graph.edges) {
    if (!targets.has(e.target)) continue;
    const types = via.get(e.source);
    if (types) types.add(e.type);
    else via.set(e.source, new Set([e.type]));
  }
  const sessions = graph.nodes
    .filter((n) => n.type === 'session' && via.has(n.id))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .map((node) => ({ node, via: [...via.get(node.id)!] }));
  return { matches, sessions };
}

export interface TopicCluster {
  topics: string[];
  /** Ids of the sessions that are about all of these topics. */
  sessions: string[];
}

/**
 * Topics that occur together, strongest first. Each cluster grows from the pair sharing the most
 * sessions while at least half of those sessions, and never fewer than two, are about every topic in it.
 */
export function topicClusters(graph: Graph): TopicCluster[] {
  const topicsOf = new Map<string, string[]>();
  const sessionsOf = new Map<string, Set<string>>();
  for (const e of graph.edges) {
    if (e.type !== 'about') continue;
    if (!topicsOf.has(e.source)) topicsOf.set(e.source, []);
    if (!sessionsOf.has(e.target)) sessionsOf.set(e.target, new Set());
    topicsOf.get(e.source)!.push(e.target);
    sessionsOf.get(e.target)!.add(e.source);
  }

  const pairs = new Map<string, { a: string; b: string; shared: number }>();
  for (const topics of topicsOf.values()) {
    topics.sort();
    topics.forEach((a, i) => {
      for (const b of topics.slice(i + 1)) {
        const pair = pairs.get(`${a}\n${b}`);
        if (pair) pair.shared++;
        else pairs.set(`${a}\n${b}`, { a, b, shared: 1 });
      }
    });
  }

  const overlap = (p: { a: string; b: string; shared: number }) =>
    p.shared / (sessionsOf.get(p.a)!.size + sessionsOf.get(p.b)!.size - p.shared);
  const seeds = [...pairs.values()]
    .filter((p) => p.shared >= 2)
    .sort((x, y) => y.shared - x.shared || overlap(y) - overlap(x));

  const labels = new Map(graph.nodes.map((n) => [n.id, n.label]));
  const taken = new Set<string>();
  const clusters: TopicCluster[] = [];
  for (const { a, b, shared } of seeds) {
    if (taken.has(a) || taken.has(b)) continue;
    const topics = [a, b];
    let sessions = [...sessionsOf.get(a)!].filter((s) => sessionsOf.get(b)!.has(s));
    for (;;) {
      const counts = new Map<string, number>();
      for (const s of sessions) {
        for (const t of topicsOf.get(s)!) {
          if (!taken.has(t) && !topics.includes(t)) counts.set(t, (counts.get(t) ?? 0) + 1);
        }
      }
      const [next, count] = [...counts].reduce((best, c) => (c[1] > best[1] ? c : best), ['', 0]);
      if (count < Math.max(2, shared / 2)) break;
      topics.push(next);
      sessions = sessions.filter((s) => sessionsOf.get(next)!.has(s));
    }
    topics.forEach((t) => taken.add(t));
    clusters.push({ topics: topics.map((t) => labels.get(t)!), sessions });
  }
  return clusters.sort((x, y) => y.sessions.length - x.sessions.length);
}
