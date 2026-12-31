import { chmodSync, existsSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import Database from 'better-sqlite3';
import { graphDbPath } from '../paths.js';
import type { Graph, GraphEdge, GraphNode } from './types.js';

export interface SavedGraph extends Graph {
  builtAt: number;
  /** Tools the graph was built from. */
  sources: string[];
}

/** Replace the saved graph. If anything fails the previous one stays. */
export function saveGraph(graph: Graph, sources: string[], path = graphDbPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new Database(path);
  try {
    chmodSync(path, 0o600);
    db.transaction(() => {
      db.exec(`
        DROP TABLE IF EXISTS nodes;
        DROP TABLE IF EXISTS edges;
        DROP TABLE IF EXISTS meta;
        CREATE TABLE nodes (id TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT NOT NULL, degree INTEGER NOT NULL, updated_at INTEGER);
        CREATE TABLE edges (source TEXT NOT NULL, target TEXT NOT NULL, type TEXT NOT NULL, weight INTEGER NOT NULL);
        CREATE TABLE meta (built_at INTEGER NOT NULL, sources TEXT NOT NULL);
      `);
      const addNode = db.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?)');
      for (const n of graph.nodes) addNode.run(n.id, n.type, n.label, n.degree, n.updatedAt ?? null);
      const addEdge = db.prepare('INSERT INTO edges VALUES (?, ?, ?, ?)');
      for (const e of graph.edges) addEdge.run(e.source, e.target, e.type, e.weight);
      db.exec('CREATE INDEX edges_source ON edges (source); CREATE INDEX edges_target ON edges (target);');
      db.prepare('INSERT INTO meta VALUES (?, ?)').run(Date.now(), JSON.stringify(sources));
    })();
  } finally {
    db.close();
  }
}

/** The saved graph, or undefined when none was built yet. */
export function loadGraph(path = graphDbPath()): SavedGraph | undefined {
  if (!existsSync(path)) return undefined;
  const db = new Database(path, { readonly: true });
  try {
    // A first build that was killed leaves a file without tables.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'meta'").get()) return undefined;
    const meta = db.prepare('SELECT built_at, sources FROM meta').get() as { built_at: number; sources: string };
    const rows = db.prepare('SELECT id, type, label, degree, updated_at FROM nodes').all() as (GraphNode & {
      updated_at: number | null;
    })[];
    return {
      builtAt: meta.built_at,
      sources: JSON.parse(meta.sources),
      nodes: rows.map(({ updated_at, ...n }) => (updated_at === null ? n : { ...n, updatedAt: updated_at })),
      edges: db.prepare('SELECT source, target, type, weight FROM edges').all() as GraphEdge[],
    };
  } finally {
    db.close();
  }
}
