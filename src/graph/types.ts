export type NodeType =
  | 'session'
  | 'file'
  | 'directory'
  | 'tool'
  | 'topic'
  | 'agent'
  | 'model'
  | 'package'
  | 'error';

/** Every edge starts at a session, except `in-directory` (file → directory). */
export type EdgeType =
  | 'modified'
  | 'read'
  | 'used'
  | 'about'
  | 'works-in'
  | 'in-directory'
  | 'ran-in'
  | 'delegated-to'
  | 'used-model'
  | 'uses-package'
  | 'hit-error';

export interface GraphNode {
  /** `<type>:<key>`, e.g. `topic:auth`, `file:/repo/a.ts`, `session:claude:<session id>`. */
  id: string;
  type: NodeType;
  label: string;
  /** Number of edges at this node. */
  degree: number;
  /** Session nodes only: last update, ms since epoch. */
  updatedAt?: number;
}

export interface GraphEdge {
  source: string;
  target: string;
  type: EdgeType;
  /** How often it happened: tool calls, edits, mentions. */
  weight: number;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}
