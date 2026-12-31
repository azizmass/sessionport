import { renderDiffHtml } from '../src/diff/html.js';
import type { DiffBlock, SessionDiff } from '../src/diff/types.js';

const none = { same: 0, changed: 0, added: 0, removed: 0 };

function makeDiff(overrides: Partial<SessionDiff> = {}): SessionDiff {
  return {
    a: { name: 'claude:aaa', title: 'First', cwd: '/work' },
    b: { name: 'codex:bbb', title: 'Second' },
    entries: [],
    counts: {
      message: { same: 3, changed: 1, added: 0, removed: 0 },
      reasoning: none,
      tool: none,
      file: none,
      agent: none,
    },
    toolCalls: [],
    files: { read: { onlyA: [], onlyB: [], both: [] }, modified: { onlyA: [], onlyB: [], both: [] } },
    metrics: [],
    ...overrides,
  };
}

const entry = (over: Partial<Extract<DiffBlock, { type: 'entry' }>> = {}): DiffBlock => ({
  type: 'entry',
  op: 'changed',
  kind: 'message',
  label: 'user',
  rows: [],
  hidden: 0,
  ...over,
});

describe('renderDiffHtml', () => {
  it('escapes every session-derived string', () => {
    const evil = `<script>alert("1")</script>&'`;
    const escaped = '&lt;script&gt;alert(&quot;1&quot;)&lt;/script&gt;&amp;&#39;';
    const files = { onlyA: [evil], onlyB: [evil], both: [] };
    const html = renderDiffHtml(
      makeDiff({
        a: { name: evil, title: evil, cwd: evil },
        b: { name: evil, title: evil, cwd: evil },
        toolCalls: [{ label: evil, a: 1, b: 2 }],
        files: { read: files, modified: files },
      }),
      [entry({ label: evil, rows: [{ op: 'changed', a: evil, b: evil }, { op: 'same', a: evil, b: evil }] })],
    );
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain(evil);
    // names twice each (title, h1) + in the side lines, titles, cwds, tool, 4 paths, label, 4 cells
    expect(html.split(escaped)).toHaveLength(1 + 4 + 6 + 1 + 4 + 1 + 4);
    expect(html).toContain(`content="default-src 'none'; style-src 'unsafe-inline'"`);
  });

  it('shows signed differences, and n/a without a difference for unrecorded metrics', () => {
    const html = renderDiffHtml(
      makeDiff({
        metrics: [
          { label: 'Tokens', a: 1500, b: 500 },
          { label: 'Messages', a: 1, b: 3 },
          { label: 'Cost', b: 0.5 },
        ],
      }),
    );
    expect(html).toContain('Tokens</th><td>1,500</td><td>500</td><td>-1,000</td>');
    expect(html).toContain('Messages</th><td>1</td><td>3</td><td>+2</td>');
    expect(html).toContain('Cost</th><td>n/a</td><td>0.5</td><td></td>');
  });

  it('puts removed text on the left and added text on the right, with markers', () => {
    const html = renderDiffHtml(makeDiff(), [
      { type: 'unchanged', count: 2 },
      entry({
        rows: [
          { op: 'removed', a: 'old' },
          { op: 'added', b: 'new' },
          { op: 'changed', a: 'left', b: 'right' },
          { op: 'same', a: 'kept', b: 'kept' },
          { op: 'gap', count: 1 },
        ],
        hidden: 7,
      }),
      { type: 'cut', count: 4 },
    ]);
    expect(html).toContain('<h3>changed message: user</h3>');
    expect(html).toContain('<tr><td class="del">- old</td><td></td></tr>');
    expect(html).toContain('<tr><td></td><td class="add">+ new</td></tr>');
    expect(html).toContain('<tr><td class="del">- left</td><td class="add">+ right</td></tr>');
    expect(html).toContain('<tr><td>  kept</td><td>  kept</td></tr>');
    expect(html).toContain('2 unchanged entries not shown.');
    expect(html).toContain('1 unchanged line not shown');
    expect(html).toContain('7 more rows are not shown.');
    expect(html).toContain('4 more differing entries are not shown.');
  });

  it('lists files per side and skips kinds that have no entries', () => {
    const html = renderDiffHtml(
      makeDiff({
        files: {
          modified: { onlyA: ['a.ts'], onlyB: ['b.ts'], both: ['c.ts', 'd.ts'] },
          read: { onlyA: [], onlyB: [], both: [] },
        },
      }),
    );
    expect(html).toMatch(/Only in A \(1\):<\/p><ul><li><code>a\.ts[\s\S]*Only in B \(1\):<\/p><ul><li><code>b\.ts/);
    expect(html).toContain('In both: 2');
    expect(html).toContain('<th scope="row">message</th>');
    expect(html).not.toContain('<th scope="row">reasoning</th>');
  });

  it('says so when nothing differs', () => {
    const counts = { ...makeDiff().counts, message: { ...none, same: 4 } };
    const html = renderDiffHtml(makeDiff({ counts }), [{ type: 'unchanged', count: 4 }]);
    expect(html).toContain('No differences');
    expect(html).not.toContain('Differing entries');
    expect(renderDiffHtml(makeDiff())).not.toContain('No differences');
  });

  it('leaves the entries out when only a summary is wanted', () => {
    const html = renderDiffHtml(makeDiff(), undefined);
    expect(html).toContain('<h2>Metrics</h2>');
    expect(html).not.toContain('Differing entries');
    expect(html).not.toContain('class="diff"');
  });
});
