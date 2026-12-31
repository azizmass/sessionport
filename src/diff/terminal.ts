import { cleanLine } from './blocks.js';
import type { DiffBlock, DiffRow, FileChanges, SessionDiff } from './types.js';

const MAX_FILES = 20;
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
const SIGN = { changed: '~', added: '+', removed: '-' } as const;

type Paint = (text: string) => string;

export function renderDiffTerminal(diff: SessionDiff, blocks: Iterable<DiffBlock> | undefined, color = false): string {
  const paint =
    (code: number): Paint =>
    (text) =>
      color ? `\x1b[${code}m${text}\x1b[0m` : text;
  const [bold, dim, red, green, yellow] = [1, 2, 31, 32, 33].map(paint);
  const out: string[] = [];

  out.push(red(`--- A  ${cleanLine(diff.a.name)}  ${cleanLine(diff.a.title)}`));
  out.push(green(`+++ B  ${cleanLine(diff.b.name)}  ${cleanLine(diff.b.title)}`));

  const table = (title: string, header: string[], rows: string[][]): void => {
    if (rows.length === 0) return;
    const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
    const line = (cells: string[]): string =>
      cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ');
    out.push('', bold(title), dim(line(header)), ...rows.map(line));
  };

  const signed = (n: number): string => (n > 0 ? '+' : '') + number.format(n);
  const metricRows = (rows: SessionDiff['metrics']): string[][] =>
    rows.map(({ label, a, b }) => [
      cleanLine(label),
      a === undefined ? 'n/a' : number.format(a),
      b === undefined ? 'n/a' : number.format(b),
      a === undefined || b === undefined ? '' : signed(b - a),
    ]);

  const kinds = { message: 'Messages', reasoning: 'Reasoning', tool: 'Tool calls', file: 'Attached files', agent: 'Agents' };
  table(
    'Structure',
    ['', 'same', 'changed', 'removed', 'added'],
    Object.entries(kinds)
      .map(([kind, label]) => {
        const c = diff.counts[kind as keyof typeof kinds];
        return { label, cells: [c.same, c.changed, c.removed, c.added] };
      })
      .filter(({ cells }) => cells.some((n) => n > 0))
      .map(({ label, cells }) => [label, ...cells.map((n) => number.format(n))]),
  );
  table('Tool calls that differ in number', ['', 'A', 'B', 'diff'], metricRows(diff.toolCalls));
  table('Tokens', ['', 'A', 'B', 'diff'], metricRows(diff.metrics));

  const files = (title: string, { onlyA, onlyB, both }: FileChanges): void => {
    if (onlyA.length + onlyB.length + both.length === 0) return;
    out.push('', bold(`${title}: ${onlyA.length} only in A, ${onlyB.length} only in B, ${both.length} in both`));
    const list = (paths: string[], sign: string, tint: Paint): void => {
      for (const path of paths.slice(0, MAX_FILES)) out.push(tint(`${sign} ${cleanLine(path)}`));
      if (paths.length > MAX_FILES) out.push(dim(`  … ${paths.length - MAX_FILES} more`));
    };
    list(onlyA, '-', red);
    list(onlyB, '+', green);
  };
  files('Files modified', diff.files.modified);
  files('Files read', diff.files.read);

  if (diff.entries.every((e) => e.op === 'same')) {
    out.push('', 'No differences: every step is the same in both sessions.');
  } else if (blocks) {
    const entry = (rows: DiffRow[]): void => {
      // Neighbouring edited lines read better as old lines, then new lines.
      let added: string[] = [];
      const flush = (): void => {
        for (const line of added) out.push(line);
        added = [];
      };
      for (const row of rows) {
        if (row.op === 'gap' || row.op === 'same') {
          flush();
          out.push(row.op === 'gap' ? dim(`  … ${row.count} unchanged lines`) : `  ${row.a}`);
          continue;
        }
        if (row.a !== undefined) out.push(red(`- ${row.a}`));
        if (row.b !== undefined) added.push(green(`+ ${row.b}`));
      }
      flush();
    };

    for (const block of blocks) {
      if (block.type === 'unchanged') {
        out.push('', dim(`… ${block.count} unchanged`));
      } else if (block.type === 'cut') {
        out.push('', yellow(`Output limit reached: ${block.count} more differing entries are not shown.`));
      } else {
        const tint = { changed: yellow, added: green, removed: red }[block.op];
        out.push('', bold(tint(`${SIGN[block.op]} ${block.op} ${block.kind}: ${block.label}`)));
        entry(block.rows);
        if (block.hidden > 0) out.push(dim(`  … ${block.hidden} more lines in this entry are not shown`));
      }
    }
  }
  return out.join('\n') + '\n';
}
