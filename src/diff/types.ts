export type EntryKind = 'message' | 'reasoning' | 'tool' | 'file' | 'agent';

/**
 * One comparable step of a session. Tools split the same conversation into
 * messages differently (OpenCode keeps a tool's output inside the assistant
 * message, Claude writes one message per block), so sessions are compared step
 * by step, with a tool call and its output as a single step.
 */
export interface DiffEntry {
  kind: EntryKind;
  /** Role for a message, tool name for a call; never sanitised for display. */
  label: string;
  /** Normalised text: what is compared is exactly what is shown. */
  body: string;
  callId?: string;
}

export type DiffOp = 'same' | 'changed' | 'added' | 'removed';

/** `a` is missing for added entries, `b` for removed ones. */
export interface EntryDiff {
  op: DiffOp;
  a?: DiffEntry;
  b?: DiffEntry;
}

export interface DiffSide {
  /** How the session is named in output, e.g. `claude:<id>`. */
  name: string;
  title: string;
  cwd?: string;
}

/** One numeric comparison row. An undefined side was not recorded by that tool. */
export interface DiffMetric {
  label: string;
  a?: number;
  b?: number;
}

export interface FileChanges {
  onlyA: string[];
  onlyB: string[];
  both: string[];
}

export type DiffCounts = Record<DiffOp, number>;

export interface SessionDiff {
  a: DiffSide;
  b: DiffSide;
  entries: EntryDiff[];
  counts: Record<EntryKind, DiffCounts>;
  /** Calls per tool name, only for tools used a different number of times. */
  toolCalls: DiffMetric[];
  files: { read: FileChanges; modified: FileChanges };
  metrics: DiffMetric[];
}

/** One line of a rendered diff. `gap` stands for `count` unchanged lines left out. */
export type DiffRow =
  | { op: 'same' | 'changed' | 'added' | 'removed'; a?: string; b?: string }
  | { op: 'gap'; count: number };

/** What renderers print, in order. */
export type DiffBlock =
  | { type: 'unchanged'; count: number }
  /** `hidden` rows were left out because the entry is very long. */
  | { type: 'entry'; op: Exclude<DiffOp, 'same'>; kind: EntryKind; label: string; rows: DiffRow[]; hidden: number }
  /** The diff hit its overall size limit; this many differing entries are not shown. */
  | { type: 'cut'; count: number };
