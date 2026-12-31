import type { Graph } from './types.js';

export function renderGraphJson({ nodes, edges }: Graph): string {
  return JSON.stringify({ nodes, edges }, null, 2);
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

/** Escaped, and without the characters XML 1.0 forbids even when escaped. */
function xml(value: unknown): string {
  return String(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/[&<>"']/g, (c) => ENTITIES[c]);
}

export function renderGraphMl({ nodes, edges }: Graph): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<graphml xmlns="http://graphml.graphdrawing.org/xmlns">',
    '<key id="type" for="node" attr.name="type" attr.type="string"/>',
    '<key id="label" for="node" attr.name="label" attr.type="string"/>',
    '<key id="updatedAt" for="node" attr.name="updatedAt" attr.type="long"/>',
    '<key id="relation" for="edge" attr.name="relation" attr.type="string"/>',
    '<key id="weight" for="edge" attr.name="weight" attr.type="int"/>',
    '<graph id="sessionport" edgedefault="directed">',
    ...nodes.map(
      (n) =>
        `<node id="${xml(n.id)}"><data key="type">${n.type}</data><data key="label">${xml(n.label)}</data>` +
        `${n.updatedAt === undefined ? '' : `<data key="updatedAt">${n.updatedAt}</data>`}</node>`,
    ),
    ...edges.map(
      (e) =>
        `<edge source="${xml(e.source)}" target="${xml(e.target)}"><data key="relation">${e.type}</data>` +
        `<data key="weight">${e.weight}</data></edge>`,
    ),
    '</graph>',
    '</graphml>',
    '',
  ].join('\n');
}
