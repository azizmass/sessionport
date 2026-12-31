import { clean } from './blocks.js';
import type { DiffBlock, DiffMetric, DiffRow, DiffSide, EntryKind, FileChanges, SessionDiff } from './types.js';

const STYLE = `
:root { color-scheme: light dark; --fg: #1f2328; --bg: #fff; --muted: #59636e; --line: #d1d9e0; --head: #f6f8fa; --del: #ffebe9; --add: #dafbe1; }
@media (prefers-color-scheme: dark) {
  :root { --fg: #f0f6fc; --bg: #0d1117; --muted: #9198a1; --line: #3d444d; --head: #151b23; --del: #4b1a1d; --add: #12381f; }
}
* { box-sizing: border-box; }
body { margin: 0 auto; max-width: 90rem; padding: 1rem; color: var(--fg); background: var(--bg); font: 1rem/1.5 system-ui, sans-serif; overflow-wrap: anywhere; }
h1 { font-size: 1.5rem; } h2 { font-size: 1.25rem; margin-top: 2rem; } h3 { font-size: 1rem; margin: 1.5rem 0 .5rem; }
table { border-collapse: collapse; }
th, td { border: 1px solid var(--line); padding: .25rem .5rem; text-align: left; vertical-align: top; }
th { background: var(--head); }
.num td { text-align: right; font-variant-numeric: tabular-nums; }
.diff { width: 100%; table-layout: fixed; font: .8125rem/1.45 ui-monospace, monospace; }
.diff td { border-width: 0 1px; white-space: pre-wrap; overflow-wrap: anywhere; }
.diff { border: 1px solid var(--line); }
.diff .del { background: var(--del); } .diff .add { background: var(--add); }
.diff .gap, .note { color: var(--muted); }
code { font-family: ui-monospace, monospace; }
@media (max-width: 40rem) { body { padding: .5rem; } th, td { padding: .2rem .3rem; } .num { font-size: .8125rem; } .diff { font-size: .6875rem; } }
`;

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text: string) => text.replace(/[&<>"']/g, (char) => ENTITIES[char]!);
const safe = (text: string) => escape(clean(text));

const plain = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
const signed = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4, signDisplay: 'exceptZero' });
const amount = (value: number | undefined) => (value === undefined ? 'n/a' : plain.format(value));
const plural = (count: number, one: string, many: string) => `${plain.format(count)} ${count === 1 ? one : many}`;

/** `head` and `rows` cells must already be escaped. */
function numberTable(head: string[], rows: string[][]): string {
  const body = rows.map(
    ([label, ...cells]) => `<tr><th scope="row">${label}</th>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`,
  );
  return `<table class="num"><thead><tr>${head.map((cell) => `<th scope="col">${cell}</th>`).join('')}</tr></thead>
<tbody>${body.join('\n')}</tbody></table>`;
}

function metricTable(label: string, metrics: DiffMetric[]): string {
  return numberTable(
    [label, 'A', 'B', 'Difference (B − A)'],
    metrics.map(({ label: name, a, b }) => [
      safe(name),
      amount(a),
      amount(b),
      a === undefined || b === undefined ? '' : signed.format(b - a),
    ]),
  );
}

function side(name: string, { name: id, title, cwd }: DiffSide): string {
  return `<p><strong>${name}:</strong> <code>${safe(id)}</code> ${safe(title)}${
    cwd ? `<br><span class="note">in <code>${safe(cwd)}</code></span>` : ''
  }</p>`;
}

function fileSection(heading: string, { onlyA, onlyB, both }: FileChanges): string {
  const list = (label: string, paths: string[]) =>
    paths.length === 0
      ? `<p>${label}: none</p>`
      : `<p>${label} (${plain.format(paths.length)}):</p><ul>${paths
          .map((path) => `<li><code>${safe(path)}</code></li>`)
          .join('\n')}</ul>`;
  return `<h3>${heading}</h3>
${list('Only in A', onlyA)}
${list('Only in B', onlyB)}
<p>In both: ${plain.format(both.length)}</p>`;
}

function diffRow(row: DiffRow): string {
  if (row.op === 'gap') {
    return `<tr><td colspan="2" class="gap">${plural(row.count, 'unchanged line', 'unchanged lines')} not shown</td></tr>`;
  }
  const cell = (text: string | undefined, mark: string, name: string) => {
    if (text === undefined) return '<td></td>';
    return row.op === 'same' ? `<td>  ${escape(text)}</td>` : `<td class="${name}">${mark} ${escape(text)}</td>`;
  };
  return `<tr>${cell(row.a, '-', 'del')}${cell(row.b, '+', 'add')}</tr>`;
}

function renderBlock(block: DiffBlock): string {
  if (block.type === 'unchanged') {
    return `<p class="note">${plural(block.count, 'unchanged entry', 'unchanged entries')} not shown.</p>`;
  }
  if (block.type === 'cut') {
    return `<p><strong>The diff is too large to show in full: ${plural(block.count, 'more differing entry is', 'more differing entries are')} not shown.</strong></p>`;
  }
  const hidden =
    block.hidden > 0
      ? `\n<p class="note">This entry is very long: ${plural(block.hidden, 'more row is', 'more rows are')} not shown.</p>`
      : '';
  return `<h3>${block.op} ${block.kind}: ${escape(block.label)}</h3>
<table class="diff"><thead><tr><th scope="col">A</th><th scope="col">B</th></tr></thead>
<tbody>${block.rows.map(diffRow).join('\n')}</tbody></table>${hidden}`;
}

/** A standalone page. Without `blocks` it holds the summary only. */
export function renderDiffHtml(diff: SessionDiff, blocks?: Iterable<DiffBlock>): string {
  const title = `${safe(diff.a.name)} vs ${safe(diff.b.name)}`;
  const counts = (Object.keys(diff.counts) as EntryKind[])
    .map((kind) => ({ kind, ...diff.counts[kind] }))
    .filter(({ same, changed, added, removed }) => same + changed + added + removed > 0);
  const identical = counts.every(({ changed, added, removed }) => changed + added + removed === 0);

  const parts = [
    `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Session diff: ${title}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>Session diff: ${title}</h1>`,
    side('A', diff.a),
    side('B', diff.b),
    '<h2>Metrics</h2>',
    metricTable('Metric', diff.metrics),
    '<h2>Entries</h2>',
  ];
  if (identical) parts.push('<p>No differences: every entry is the same in both sessions.</p>');
  if (counts.length > 0) {
    parts.push(
      numberTable(
        ['Kind', 'Same', 'Changed', 'Only in A', 'Only in B'],
        counts.map(({ kind, same, changed, added, removed }) => [
          kind,
          ...[same, changed, removed, added].map((count) => plain.format(count)),
        ]),
      ),
    );
  }
  if (diff.toolCalls.length > 0) {
    parts.push('<h2>Tool calls that differ</h2>', metricTable('Tool', diff.toolCalls));
  }
  parts.push('<h2>Files</h2>', fileSection('Modified', diff.files.modified), fileSection('Read', diff.files.read));
  if (blocks && !identical) {
    parts.push('<h2>Differing entries</h2>');
    for (const block of blocks) parts.push(renderBlock(block));
  }
  parts.push('</main>\n</body>\n</html>\n');
  return parts.join('\n');
}
