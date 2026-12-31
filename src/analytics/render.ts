import type { Analytics, CountRow } from './analyze.js';
import type { Usage } from './usage.js';

/** Titles, paths and tool names come from session files; control and bidi characters could drive the terminal. */
function plain(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
}

/** Cuts from the end, or from the start for paths, whose last part matters most. */
function fit(text: string, width: number, keepEnd = false): string {
  const chars = [...plain(text)];
  if (chars.length <= width) return chars.join('').padEnd(width);
  return keepEnd ? '…' + chars.slice(1 - width).join('') : chars.slice(0, width - 1).join('') + '…';
}

function compact(n: number): string {
  for (const [size, unit] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']] as const) {
    if (n >= size) return (n / size).toFixed(1) + unit;
  }
  return String(n);
}

function cost(usage: Usage): string {
  if (usage.cost === null) return 'unknown';
  return `$${usage.cost.toFixed(2)}${usage.unpricedTokens > 0 ? '+' : ''}`;
}

function section(title: string, lines: string[]): string[] {
  return lines.length === 0 ? [] : ['', title, '-'.repeat(80), ...lines];
}

const DAYS = 30;
const ROWS = 10;

export function renderAnalyticsText(a: Analytics): string {
  const t = a.totals.tokens;
  const columns = (usage: Usage): string =>
    `${compact(usage.tokens.total).padStart(8)} tokens ${cost(usage).padStart(11)}`;
  const counts = (rows: CountRow[], unit: string, keepEnd = false): string[] =>
    rows.slice(0, ROWS).map((r) => `  ${fit(r.name, 60, keepEnd)} ${String(r.count).padStart(7)} ${unit}`);
  const busiest = Math.max(1, ...a.byDay.map((d) => d.tokens.total));

  return [
    `Session analytics — ${a.since === null ? 'all time' : `since ${new Date(a.since).toLocaleString()}`}`,
    '='.repeat(80),
    `Sessions  ${a.totals.sessions}`,
    `Messages  ${a.totals.messages}`,
    `Tokens    ${compact(t.total)} (input ${compact(t.input)}, output ${compact(t.output)}, reasoning ${compact(t.reasoning)}, ` +
      `cache read ${compact(t.cacheRead)}, cache write ${compact(t.cacheWrite)})`,
    `Cost      ${cost(a.totals)} (estimate at API list prices, not what a subscription charges)`,
    ...(a.unpricedModels.length > 0
      ? [`          + means tokens without a price are left out. No price for: ${a.unpricedModels.map(plain).join(', ')}`]
      : []),
    ...section(
      `Tokens per day${a.byDay.length > DAYS ? ` (last ${DAYS} of ${a.byDay.length} active days)` : ''}`,
      a.byDay.slice(-DAYS).map((d) => {
        const bar = '█'.repeat(Math.round((d.tokens.total / busiest) * 28));
        return `  ${fit(d.name, 12)} ${bar.padEnd(28)} ${columns(d)}`;
      }),
    ),
    ...section('By tool', a.byTool.map((r) => `  ${fit(r.name, 32)} ${String(r.sessions).padStart(5)} sessions ${columns(r)}`)),
    ...section('By model', a.byModel.map((r) => `  ${fit(r.name, 32)} ${String(r.sessions).padStart(5)} sessions ${columns(r)}`)),
    ...section(
      `By session${a.bySession.length > ROWS ? ` (top ${ROWS} of ${a.bySession.length})` : ''}`,
      a.bySession.slice(0, ROWS).map((r) => `  ${fit(r.tool, 9)}${fit(r.title, 38)} ${columns(r)}`),
    ),
    ...section('Top tools', counts(a.topTools, 'calls')),
    ...section('Most-modified files', counts(a.topFiles, 'edits', true)),
    ...section('Most-discussed topics (words in prompts)', counts(a.topTopics, 'sessions')),
  ].join('\n');
}

function csvCell(value: string | number): string {
  if (typeof value === 'number') return String(value);
  const text = value.replace(/(?![\t\r\n])[\p{Cc}\p{Cf}]/gu, '');
  // Spreadsheets run a cell that starts with one of these as a formula, even when it is quoted.
  const safe = /^\s*[=+\-@＝＋－＠]|^[\t\r\n]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** One table for every breakdown; `section` says which one a row belongs to. */
export function renderAnalyticsCsv(a: Analytics): string {
  const usage = ({ tokens: t, cost, unpricedTokens }: Usage): (string | number)[] => [
    t.input, t.output, t.reasoning, t.cacheRead, t.cacheWrite, t.total,
    cost === null ? 'unknown' : Number(cost.toFixed(6)),
    unpricedTokens,
  ];
  const count = (section: string, rows: CountRow[]): (string | number)[][] =>
    rows.map((r) => [section, r.name, ...Array<string>(11).fill(''), r.count]);
  const rows: (string | number)[][] = [
    ['total', '', '', a.totals.sessions, a.totals.messages, ...usage(a.totals), ''],
    ...a.byDay.map((r) => ['day', r.name, '', r.sessions, r.messages, ...usage(r), '']),
    ...a.byTool.map((r) => ['tool', r.name, '', r.sessions, r.messages, ...usage(r), '']),
    ...a.byModel.map((r) => ['model', r.name, '', r.sessions, r.messages, ...usage(r), '']),
    ...a.bySession.map((r) => ['session', `${r.tool}:${r.id}`, r.title, 1, r.messages, ...usage(r), '']),
    ...count('tool_calls', a.topTools),
    ...count('file_edits', a.topFiles),
    ...count('topic_sessions', a.topTopics),
  ];
  const header =
    'section,name,title,sessions,messages,input_tokens,output_tokens,reasoning_tokens,cache_read_tokens,' +
    'cache_write_tokens,total_tokens,cost_usd,unpriced_tokens,count';
  return [header, ...rows.map((row) => row.map((v) => (v === '' ? '' : csvCell(v))).join(','))].join('\r\n') + '\r\n';
}
