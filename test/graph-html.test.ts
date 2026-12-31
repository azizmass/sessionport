import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { renderGraphHtml } from '../src/graph/html.js';
import type { Graph } from '../src/graph/types.js';

const hostile = '</script><img src=x onerror=alert(1)> & <!-- \u2028\u2029 "quoted" \\ é';
const graph: Graph = {
  nodes: [
    { id: 'session:claude:1', type: 'session', label: hostile, degree: 1, updatedAt: 1700000000000 },
    { id: 'file:/a.ts', type: 'file', label: '/a.ts', degree: 1 },
  ],
  edges: [
    { source: 'session:claude:1', target: 'file:/a.ts', type: 'modified', weight: 3 },
    { source: 'session:claude:1', target: 'file:/missing.ts', type: 'read', weight: 1 },
  ],
};

function embedded(html: string) {
  const json = /<script type="application\/json" id="data">(.*?)<\/script>/s.exec(html)![1];
  return { json, data: JSON.parse(json) };
}

describe('graph page', () => {
  it('embeds hostile labels without letting them break out, and gives them back unchanged', () => {
    const html = renderGraphHtml(graph);
    const { json, data } = embedded(html);
    expect(json).not.toMatch(/[<>&\u2028\u2029]/);
    expect(html).not.toContain('<img');
    expect(html.match(/<\/script>/g)).toHaveLength(2);
    expect(data.nodes).toEqual([[0, hostile, 1700000000000], [1, '/a.ts', null]]);
  });

  it('stores edges as indexes and drops those without both ends', () => {
    const { data } = embedded(renderGraphHtml(graph));
    expect(data.edges).toEqual([0, 1, data.edgeTypes.indexOf('modified'), 3]);
  });

  it('renders an empty graph', () => {
    const { data } = embedded(renderGraphHtml({ nodes: [], edges: [] }));
    expect(data).toMatchObject({ nodes: [], edges: [] });
  });

  it('references nothing external and allows only its own script', () => {
    const html = renderGraphHtml({ nodes: [], edges: [] });
    expect(html).not.toMatch(/https?:\/\/|\ssrc=|\shref=|@import|url\(|innerHTML/);
    const script = /<script>(.*?)<\/script>/s.exec(html)![1];
    const hash = createHash('sha256').update(script).digest('base64');
    expect(html).toContain(`default-src 'none'; script-src 'sha256-${hash}'`);
    expect(() => new Function(script)).not.toThrow();
  });
});
