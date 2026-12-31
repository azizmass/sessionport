import { stripVTControlCharacters } from 'util';
import { lcs } from './lcs.js';
import type { DiffBlock, DiffEntry, DiffRow, EntryDiff, SessionDiff } from './types.js';

const CONTEXT = 3;
const MAX_ENTRY_ROWS = 200;
const MAX_ROWS = 50_000;
const MAX_LINE = 400;

/**
 * Session text can carry escape sequences that repaint a terminal, and bidi marks that
 * make text read differently than it is. Drops both; keeps newlines and tabs.
 */
export function clean(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '');
}

/** `clean` for text that has to stay on one line, such as a title or a path. */
export function cleanLine(text: string): string {
  return clean(text).replace(/\s+/g, ' ').trim();
}

/** Shorten a line to a window starting at `from`, marking what was cut. */
function clip(line: string | undefined, from: number): string | undefined {
  if (line === undefined || line.length <= MAX_LINE) return line;
  const end = from + MAX_LINE;
  return (from > 0 ? '…' : '') + line.slice(from, end) + (end < line.length ? `… (${line.length} chars)` : '');
}

/** Two long lines are cut around their first difference, or they would look the same. */
function clipRow(row: DiffRow): DiffRow {
  if (row.op === 'gap') return row;
  const { a = '', b = '' } = row;
  let from = 0;
  if (row.op === 'changed' && Math.max(a.length, b.length) > MAX_LINE) {
    while (from < a.length && a[from] === b[from]) from++;
    from = Math.max(0, from - 40);
  }
  return { op: row.op, a: clip(row.a, from), b: clip(row.b, from) };
}

/** Line diff of two texts, one row per line pair. */
export function diffLines(a: string, b: string): DiffRow[] {
  const linesA = a.split('\n');
  const linesB = b.split('\n');
  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  for (const [x, y] of [...lcs(linesA, linesB), [linesA.length, linesB.length]]) {
    while (i < x && j < y) rows.push({ op: 'changed', a: linesA[i++], b: linesB[j++] });
    while (i < x) rows.push({ op: 'removed', a: linesA[i++] });
    while (j < y) rows.push({ op: 'added', b: linesB[j++] });
    if (x < linesA.length) rows.push({ op: 'same', a: linesA[i++], b: linesB[j++] });
  }
  return rows;
}

function collapse(rows: DiffRow[]): DiffRow[] {
  const out: DiffRow[] = [];
  for (let i = 0; i < rows.length; ) {
    if (rows[i].op !== 'same') {
      out.push(rows[i++]);
      continue;
    }
    let end = i;
    while (end < rows.length && rows[end].op === 'same') end++;
    const before = i === 0 ? 0 : CONTEXT;
    const after = end === rows.length ? 0 : CONTEXT;
    const hidden = end - i - before - after;
    if (hidden > 1) {
      out.push(...rows.slice(i, i + before), { op: 'gap', count: hidden }, ...rows.slice(end - after, end));
    } else {
      out.push(...rows.slice(i, end));
    }
    i = end;
  }
  return out;
}

function entryRows({ op, a, b }: EntryDiff): DiffRow[] {
  if (op === 'removed') return a!.body.split('\n').map((line) => ({ op: 'removed', a: line }));
  if (op === 'added') return b!.body.split('\n').map((line) => ({ op: 'added', b: line }));
  return collapse(diffLines(a!.body, b!.body));
}

/** The differing entries in order, bounded so that any two sessions give a usable output. */
export function* diffBlocks(diff: SessionDiff): Generator<DiffBlock> {
  let unchanged = 0;
  let shown = 0;
  for (let i = 0; i < diff.entries.length; i++) {
    const entry = diff.entries[i];
    if (entry.op === 'same') {
      unchanged++;
      continue;
    }
    if (unchanged > 0) yield { type: 'unchanged', count: unchanged };
    unchanged = 0;
    if (shown >= MAX_ROWS) {
      yield { type: 'cut', count: diff.entries.slice(i).filter((e) => e.op !== 'same').length };
      return;
    }
    const rows = entryRows(entry);
    const visible = rows.slice(0, MAX_ENTRY_ROWS).map(clipRow);
    shown += visible.length;
    const { kind, label } = (entry.a ?? entry.b) as DiffEntry;
    yield {
      type: 'entry',
      op: entry.op,
      kind,
      label: cleanLine(label),
      rows: visible,
      hidden: rows.length - visible.length,
    };
  }
  if (unchanged > 0) yield { type: 'unchanged', count: unchanged };
}
