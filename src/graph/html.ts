import { createHash } from 'node:crypto';
import type { Graph, NodeType } from './types.js';

const NODE_TYPES: NodeType[] = [
  'session', 'file', 'directory', 'tool', 'topic', 'agent', 'model', 'package', 'error',
];

/** One self-contained page: no network, no dependency. Labels are untrusted and only ever travel as JSON. */
export function renderGraphHtml(graph: Graph): string {
  const index = new Map(graph.nodes.map((node, i) => [node.id, i]));
  const edgeTypes = [...new Set(graph.edges.map((edge) => edge.type))];
  const edges: number[] = [];
  for (const edge of graph.edges) {
    const source = index.get(edge.source);
    const target = index.get(edge.target);
    if (source === undefined || target === undefined) continue;
    edges.push(source, target, edgeTypes.indexOf(edge.type), edge.weight);
  }
  const data = {
    types: NODE_TYPES,
    edgeTypes,
    nodes: graph.nodes.map((node) => [NODE_TYPES.indexOf(node.type), node.label, node.updatedAt]),
    // Flat [source, target, type, weight, ...] keeps large graphs small.
    edges,
  };
  const json = JSON.stringify(data).replace(
    /[<>&\u2028\u2029]/g,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  const hash = createHash('sha256').update(SCRIPT).digest('base64');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>sessionport knowledge graph</title>
<style>${STYLE}</style>
</head>
<body>
<aside>
<h1>Knowledge graph</h1>
<p id="status" role="status" aria-live="polite"></p>
<label for="search">Search all nodes</label>
<input id="search" type="search" autocomplete="off" spellcheck="false">
<p id="found" role="status" aria-live="polite"></p>
<ul id="results"></ul>
<fieldset><legend>Show types</legend><div id="filters"></div></fieldset>
</aside>
<main>
<canvas id="canvas" tabindex="0" role="application" aria-label="Graph drawing. Arrow keys move, plus and minus zoom, 0 fits everything. Use the search to select a node."></canvas>
<p id="empty" hidden>This graph is empty: no sessions were found.</p>
<div id="zoom"><button type="button" id="in" aria-label="Zoom in">+</button><button type="button" id="out" aria-label="Zoom out">−</button><button type="button" id="fit">Fit</button></div>
<section id="panel" aria-label="Selected node" hidden></section>
</main>
<noscript>This page needs JavaScript to draw the graph.</noscript>
<script type="application/json" id="data">${json}</script>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

// Nine types exceed what hue alone can separate, so each also has a shape (see SHAPES).
const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--side:#f6f6f6;--text:#191919;--muted:#5f5f5f;--line:#d4d4d4;--edge:#8a8a8a;
--session:#257de0;--file:#f47230;--directory:#7d7d7d;--tool:#00b894;--topic:#f2a600;--agent:#ee7fac;--model:#6a4ce2;--package:#008a17;--error:#ec4647}
@media (prefers-color-scheme:dark){:root{--bg:#191919;--side:#222;--text:#efefef;--muted:#a8a8a8;--line:#444;--edge:#8a8a8a;
--session:#338ced;--file:#e76624;--directory:#929292;--tool:#00a888;--topic:#d28e05;--agent:#e24d8b;--model:#9887ef;--package:#0aac23;--error:#eb6263}}
*{box-sizing:border-box}[hidden]{display:none!important}
body{margin:0;height:100vh;display:grid;grid-template-columns:290px minmax(0,1fr);font:14px/1.45 system-ui,sans-serif;background:var(--bg);color:var(--text)}
aside{overflow:auto;padding:16px;background:var(--side);border-right:1px solid var(--line)}
h1{font-size:17px;margin:0 0 6px}h2{font-size:15px;margin:0 32px 4px 0;overflow-wrap:anywhere}h3{font-size:13px;margin:14px 0 4px}
p{margin:0 0 10px;color:var(--muted)}label{display:block}
input[type=search]{width:100%;margin:4px 0 6px;padding:7px 9px;font:inherit;color:inherit;background:var(--bg);border:1px solid var(--edge);border-radius:6px}
ul{list-style:none;margin:0 0 12px;padding:0}#results{max-height:40vh;overflow:auto}
button{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:5px 10px;cursor:pointer}
button:hover{border-color:var(--text)}:focus-visible{outline:2px solid var(--session);outline-offset:-2px}
li button{display:flex;gap:7px;align-items:center;width:100%;border-color:transparent;background:none;padding:4px 6px;text-align:left}
li button span:nth-child(2){flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
small{color:var(--muted)}fieldset{border:1px solid var(--line);border-radius:6px;margin:0;padding:6px 10px}
fieldset label{display:flex;gap:7px;align-items:center;padding:3px 0;cursor:pointer}fieldset small{margin-left:auto}
.mark{flex:none;width:13px;height:13px}
main{position:relative;overflow:hidden;min-height:0}canvas{position:absolute;inset:0;width:100%;height:100%;touch-action:none;cursor:grab}
#empty{position:absolute;inset:45% 0 auto;text-align:center}
#zoom{position:absolute;left:12px;bottom:12px;display:flex;gap:4px}
#panel{position:absolute;top:12px;right:12px;width:300px;max-width:calc(100% - 24px);max-height:calc(100% - 24px);overflow:auto;padding:14px;background:var(--side);border:1px solid var(--line);border-radius:8px}
#panel>button{position:absolute;top:8px;right:8px;padding:1px 8px}
@media (max-width:700px){body{grid-template:45vh minmax(0,1fr)/1fr}aside{border-right:0;border-bottom:1px solid var(--line)}}
@media (max-width:860px){#panel{max-height:55%}}
`;

const SCRIPT = String.raw`
'use strict';
const MAX_NODES = 400, MAX_EDGES = 3000, MAX_NEIGHBOURS = 40, MAX_RESULTS = 30, MAX_LISTED = 12;
const ALWAYS_LABELLED = 25, COOL = 0.005;
// [sides, rotation in turns] per type
const SHAPES = { session: [24, 0], file: [4, 1 / 8], directory: [4, 1 / 8], tool: [3, -1 / 4], topic: [4, 0],
  agent: [24, 0], model: [4, 0], package: [6, 0], error: [3, 1 / 4] };
const $ = (id) => document.getElementById(id);
const { types: T, edgeTypes: ET, nodes: N, edges: E } = JSON.parse($('data').textContent);
const canvas = $('canvas'), ctx = canvas.getContext('2d'), panel = $('panel');
const reduced = matchMedia('(prefers-reduced-motion: reduce)'), dark = matchMedia('(prefers-color-scheme: dark)');
const num = (n) => n.toLocaleString('en');

const adj = N.map(() => []);
for (let e = 0; e < E.length; e += 4) { adj[E[e]].push(e); if (E[e] !== E[e + 1]) adj[E[e + 1]].push(e); }
const other = (e, i) => (E[e] === i ? E[e + 1] : E[e]);
const lower = N.map((n) => n[1].toLowerCase());
const order = N.map((_, i) => i).sort((a, b) => adj[b].length - adj[a].length || a - b);
const enabled = T.map(() => true);

let nodes = [], links = [], drawn = new Map(), alpha = 0, frame = 0;
let selected = -1, hovered = -1, follow = -1, autoFit = true, drag = null, colors = {};
let W = 1, H = 1;
const view = { x: 0, y: 0, k: 1 };

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function points(type) {
  const [sides, turn] = SHAPES[type];
  return Array.from({ length: sides }, (_, i) => {
    const a = (i / sides + turn) * 2 * Math.PI;
    return [Math.cos(a), Math.sin(a)];
  });
}
const outlines = T.map(points);
function mark(t) {
  const span = el('span', undefined, 'mark');
  span.style.background = 'var(--' + T[t] + ')';
  span.style.clipPath = 'polygon(' + outlines[t].map(([x, y]) => (50 + 50 * x) + '% ' + (50 + 50 * y) + '%').join() + ')';
  return span;
}
function nodeButton(i, note) {
  const li = el('li'), button = el('button');
  button.type = 'button';
  button.title = T[N[i][0]] + ': ' + N[i][1];
  button.append(mark(N[i][0]), el('span', N[i][1] || '(no label)'), el('small', note));
  button.onclick = () => select(i, true);
  li.append(button);
  return li;
}

// Choose what to draw. An equal share per type keeps sessions, where edges start, next to what they touch.
function rebuild(focus) {
  const pick = new Set();
  if (focus >= 0) {
    pick.add(focus);
    for (const e of [...adj[focus]].sort((a, b) => E[b + 3] - E[a + 3])) {
      if (pick.size > MAX_NEIGHBOURS) break;
      if (enabled[N[other(e, focus)][0]]) pick.add(other(e, focus));
    }
  }
  const share = Math.floor(MAX_NODES / Math.max(1, enabled.filter(Boolean).length)), left = T.map(() => share);
  const linked = (i) => adj[i].some((e) => pick.has(other(e, i)));
  // Sessions, then nodes linked to what is drawn (others would look unconnected), then whatever still fits.
  for (const wanted of [
    (i) => T[N[i][0]] === 'session' && left[N[i][0]]-- > 0,
    (i) => left[N[i][0]] > 0 && linked(i) && left[N[i][0]]-- > 0,
    linked,
    () => true,
  ]) for (const i of order) {
    if (pick.size >= MAX_NODES) break;
    if (enabled[N[i][0]] && !pick.has(i) && wanted(i)) pick.add(i);
  }
  const old = drawn, near = old.get(focus) || { x: 0, y: 0 };
  drawn = new Map();
  let k = 0;
  for (const i of pick) {
    const a = k * 2.4, d = 14 * Math.sqrt(k++ + 0.5);
    drawn.set(i, old.get(i) || { i, x: near.x + d * Math.cos(a), y: near.y + d * Math.sin(a), vx: 0, vy: 0, n: 0,
      r: Math.min(18, 3 + 1.6 * Math.log2(1 + adj[i].length)) });
  }
  nodes = [...drawn.values()];
  let between = [];
  for (const n of nodes) for (const e of adj[n.i]) if (E[e] === n.i && E[e + 1] !== n.i && drawn.has(E[e + 1])) between.push(e);
  const total = between.length, rank = (e) => (E[e] === focus || E[e + 1] === focus ? Infinity : E[e + 3]);
  if (total > MAX_EDGES) between = between.sort((a, b) => (rank(a) === rank(b) ? 0 : rank(b) - rank(a))).slice(0, MAX_EDGES);
  for (const n of nodes) n.n = 0;
  links = between.map((e) => { const a = drawn.get(E[e]), b = drawn.get(E[e + 1]); a.n++; b.n++; return { a, b }; });

  const possible = N.reduce((sum, n) => sum + enabled[n[0]], 0);
  $('status').textContent = !N.length ? 'The graph is empty.'
    : nodes.length === N.length ? 'Showing all ' + num(N.length) + ' nodes.'
    : 'Showing ' + num(nodes.length) + ' of ' + num(N.length) + ' nodes (' +
      (possible > nodes.length ? 'most connected' : 'enabled types') + '). Use search or filters to see others.';
  if (total > links.length) $('status').textContent += ' Drawing ' + num(links.length) + ' of ' + num(total) + ' edges between them.';
  heat(1);
}

function tick() {
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i];
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j], dx = b.x - a.x || 0.1, dy = b.y - a.y || 0.1;
      const f = (-260 * alpha) / Math.max(dx * dx + dy * dy, 30);
      a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
    }
  }
  for (const { a, b } of links) {
    const dx = b.x + b.vx - a.x - a.vx || 0.1, dy = b.y + b.vy - a.y - a.vy || 0.1, d = Math.hypot(dx, dy);
    const f = ((d - 50 - a.r - b.r) / d) * alpha / Math.min(a.n, b.n), share = a.n / (a.n + b.n);
    a.vx += dx * f * (1 - share); a.vy += dy * f * (1 - share); b.vx -= dx * f * share; b.vy -= dy * f * share;
  }
  for (const n of nodes) {
    n.vx = (n.vx - n.x * 0.06 * alpha) * 0.6; n.vy = (n.vy - n.y * 0.06 * alpha) * 0.6;
    if (drag && drag.node === n) { n.vx = n.vy = 0; continue; }
    n.x += n.vx; n.y += n.vy;
  }
  alpha *= 0.98;
}
function heat(value) {
  alpha = Math.max(alpha, value);
  if (reduced.matches) while (alpha > COOL) tick();
  redraw();
}
function redraw() { if (!frame) frame = requestAnimationFrame(step); }
function step() {
  frame = 0;
  if (alpha > COOL) tick();
  if (follow >= 0) {
    // Centre in the part of the drawing the panel leaves free: beside it, or below it on a narrow screen.
    const n = drawn.get(follow), beside = W - panel.offsetWidth > 250;
    view.x = (beside ? W - panel.offsetWidth : W) / 2 - n.x * view.k;
    view.y = (beside ? H : H + panel.offsetHeight) / 2 - n.y * view.k;
  }
  else if (autoFit) fit();
  draw();
  if (alpha > COOL) redraw();
}
function fit() {
  if (!nodes.length) return;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of nodes) { x0 = Math.min(x0, n.x - n.r); y0 = Math.min(y0, n.y - n.r); x1 = Math.max(x1, n.x + n.r); y1 = Math.max(y1, n.y + n.r); }
  view.k = Math.min(1.6, (W - 80) / (x1 - x0), (H - 80) / (y1 - y0));
  view.k = Math.max(0.05, view.k);
  view.x = W / 2 - ((x0 + x1) / 2) * view.k; view.y = H / 2 - ((y0 + y1) / 2) * view.k;
}

function shorten(i, max) {
  const [t, label] = N[i];
  if (label.length <= max) return label;
  return T[t] === 'file' || T[t] === 'directory' ? '…' + label.slice(1 - max) : label.slice(0, max - 1) + '…';
}
function draw() {
  const ratio = devicePixelRatio || 1, active = hovered >= 0 ? hovered : selected, { x: ox, y: oy, k } = view;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const close = new Set([active, selected]);
  const lines = (wanted) => {
    ctx.beginPath();
    for (const { a, b } of links) if ((a.i === active || b.i === active) === wanted) {
      ctx.moveTo(a.x * k + ox, a.y * k + oy); ctx.lineTo(b.x * k + ox, b.y * k + oy);
      if (wanted) close.add(a.i).add(b.i);
    }
    ctx.stroke();
  };
  ctx.strokeStyle = colors.edge; ctx.lineWidth = 1; ctx.globalAlpha = active >= 0 ? 0.08 : links.length > 1000 ? 0.2 : 0.4;
  lines(false);
  ctx.strokeStyle = colors.text; ctx.lineWidth = 1.5; ctx.globalAlpha = 0.6;
  if (active >= 0) lines(true);
  for (const n of nodes) {
    const x = n.x * k + ox, y = n.y * k + oy, r = Math.max(3, n.r * k), t = N[n.i][0];
    ctx.globalAlpha = active < 0 || close.has(n.i) ? 1 : 0.2;
    ctx.beginPath();
    for (const [px, py] of outlines[t]) ctx.lineTo(x + px * r, y + py * r);
    ctx.closePath();
    ctx.fillStyle = colors[T[t]]; ctx.fill();
    ctx.strokeStyle = n.i === selected ? colors.text : colors.bg; ctx.lineWidth = n.i === selected ? 3 : 1; ctx.stroke();
  }
  // Labels go out in order of importance and are dropped where they would overlap one already placed.
  ctx.globalAlpha = 1; ctx.font = '12px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.strokeStyle = colors.bg; ctx.lineWidth = 3; ctx.lineJoin = 'round'; ctx.fillStyle = colors.text;
  const rank = (n) => (n.i === active ? 1e6 : n.i === selected ? 1e5 : close.has(n.i) ? 1e4 : 0) + n.r;
  const boxes = [];
  for (const [place, n] of [...nodes].sort((a, b) => rank(b) - rank(a)).entries()) {
    const near = close.has(n.i), r = Math.max(3, n.r * k), x = n.x * k + ox, y = n.y * k + oy + r + 2;
    if (active >= 0 ? !near : r < 9 && k < 1.5 && place >= ALWAYS_LABELLED) continue;
    if (x < 0 || x > W || y < 0 || y > H) continue;
    const text = shorten(n.i, n.i === active ? 60 : 26), half = ctx.measureText(text).width / 2 + 3;
    if (boxes.some((b) => x - half < b[1] && x + half > b[0] && y < b[2] + 15 && y + 15 > b[2])) continue;
    boxes.push([x - half, x + half, y]);
    ctx.strokeText(text, x, y); ctx.fillText(text, x, y);
  }
}

function select(i, fromList) {
  selected = i; hovered = -1;
  if (!drawn.has(i)) rebuild(i);
  const [t, label, updatedAt] = N[i], close = el('button', '×'), title = el('h2', label || '(no label)');
  close.type = 'button'; close.onclick = clear; close.setAttribute('aria-label', 'Close details');
  title.tabIndex = -1;
  panel.replaceChildren(close, title, el('p', T[t] + ' · ' + num(adj[i].length) + (adj[i].length === 1 ? ' connection' : ' connections') +
    (updatedAt ? ' · updated ' + new Date(updatedAt).toLocaleString() : '')));
  const groups = new Map();
  for (const e of adj[i]) { const g = groups.get(E[e + 2]) || []; g.push(e); groups.set(E[e + 2], g); }
  for (const [type, list] of groups) {
    list.sort((a, b) => E[b + 3] - E[a + 3]);
    const ul = el('ul');
    for (const e of list.slice(0, MAX_LISTED)) ul.append(nodeButton(other(e, i), E[e + 3] > 1 ? '×' + num(E[e + 3]) : ''));
    if (list.length > MAX_LISTED) ul.append(el('li', num(list.length - MAX_LISTED) + ' more'));
    panel.append(el('h3', ET[type].replaceAll('-', ' ') + ' (' + num(list.length) + ')'), ul);
  }
  panel.hidden = false; panel.scrollTop = 0;
  if (fromList) { follow = i; autoFit = false; view.k = Math.max(view.k, 1); title.focus(); }
  redraw();
}
function clear() {
  if (panel.contains(document.activeElement)) canvas.focus();
  selected = follow = -1; panel.hidden = true; redraw();
}
function zoom(factor, x = W / 2, y = H / 2) {
  const k = Math.min(8, Math.max(0.05, view.k * factor));
  view.x = x - (x - view.x) * (k / view.k); view.y = y - (y - view.y) * (k / view.k); view.k = k;
  autoFit = false; redraw();
}
function pan(dx, dy) { view.x += dx; view.y += dy; autoFit = false; follow = -1; redraw(); }
function fitAll() { autoFit = true; follow = -1; redraw(); }
function hit(x, y) {
  let best = null, distance = Infinity;
  for (const n of nodes) {
    const d = Math.hypot(n.x * view.k + view.x - x, n.y * view.k + view.y - y);
    if (d < distance && d <= Math.max(8, n.r * view.k + 2)) { best = n; distance = d; }
  }
  return best;
}

canvas.onpointerdown = (ev) => {
  if (ev.button || drag) return;
  canvas.setPointerCapture(ev.pointerId);
  drag = { id: ev.pointerId, node: hit(ev.offsetX, ev.offsetY), x: ev.offsetX, y: ev.offsetY, moved: false };
};
canvas.onpointermove = (ev) => {
  const x = ev.offsetX, y = ev.offsetY;
  if (!drag) {
    const n = hit(x, y), next = n ? n.i : -1;
    canvas.style.cursor = n ? 'pointer' : 'grab';
    if (next !== hovered) { hovered = next; redraw(); }
    return;
  }
  if (ev.pointerId !== drag.id || (!drag.moved && Math.hypot(x - drag.x, y - drag.y) < 4)) return;
  drag.moved = true; autoFit = false; follow = -1; canvas.style.cursor = 'grabbing';
  if (drag.node) {
    drag.node.x = (x - view.x) / view.k; drag.node.y = (y - view.y) / view.k;
    if (reduced.matches) redraw(); else heat(0.2);
  } else { pan(x - drag.x, y - drag.y); drag.x = x; drag.y = y; }
};
canvas.onpointerup = (ev) => {
  if (!drag || ev.pointerId !== drag.id) return;
  const { node, moved } = drag;
  drag = null; canvas.style.cursor = 'grab';
  if (!moved) { if (node) select(node.i); else clear(); }
};
canvas.onpointercancel = () => { drag = null; };
canvas.onpointerleave = () => { if (!drag && hovered >= 0) { hovered = -1; redraw(); } };
canvas.addEventListener('wheel', (ev) => {
  ev.preventDefault(); follow = -1;
  zoom(Math.exp(-ev.deltaY * (ev.deltaMode ? 20 : 1) * 0.0015), ev.offsetX, ev.offsetY);
}, { passive: false });
canvas.onkeydown = (ev) => {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const act = { ArrowLeft: () => pan(60, 0), ArrowRight: () => pan(-60, 0), ArrowUp: () => pan(0, 60), ArrowDown: () => pan(0, -60),
    '+': () => zoom(1.3), '=': () => zoom(1.3), '-': () => zoom(1 / 1.3), 0: fitAll }[ev.key];
  if (act) { ev.preventDefault(); act(); }
};
addEventListener('keydown', (ev) => { if (ev.key === 'Escape') clear(); });
$('in').onclick = () => zoom(1.3);
$('out').onclick = () => zoom(1 / 1.3);
$('fit').onclick = fitAll;

$('search').oninput = () => {
  const query = $('search').value.trim().toLowerCase(), found = query ? order.filter((i) => lower[i].includes(query)) : [];
  $('results').replaceChildren(...found.slice(0, MAX_RESULTS).map((i) => nodeButton(i, T[N[i][0]])));
  $('found').textContent = !query ? '' : num(found.length) + (found.length === 1 ? ' match' : ' matches') +
    (found.length > MAX_RESULTS ? ', first ' + MAX_RESULTS + ' listed' : '');
};
const counts = T.map(() => 0);
for (const n of N) counts[n[0]]++;
T.forEach((type, t) => {
  const label = el('label'), box = el('input');
  box.type = 'checkbox'; box.checked = true;
  box.onchange = () => {
    enabled[t] = box.checked;
    if (selected >= 0 && !enabled[N[selected][0]]) clear();
    follow = -1; hovered = -1; autoFit = true;
    rebuild(selected);
  };
  label.append(box, mark(t), el('span', type), el('small', num(counts[t])));
  $('filters').append(label);
});

function readColors() {
  const css = getComputedStyle(document.documentElement);
  for (const name of [...T, 'bg', 'text', 'edge']) colors[name] = css.getPropertyValue('--' + name).trim();
  redraw();
}
function resize() {
  const ratio = devicePixelRatio || 1;
  W = canvas.clientWidth; H = canvas.clientHeight;
  canvas.width = Math.round(W * ratio); canvas.height = Math.round(H * ratio);
  redraw();
}
dark.addEventListener('change', readColors);
new ResizeObserver(resize).observe(canvas);
// Moving to a screen with another density does not change the CSS size, so the observer above misses it.
function watchDensity() {
  resize();
  matchMedia('(resolution: ' + devicePixelRatio + 'dppx)').addEventListener('change', watchDensity, { once: true });
}
$('empty').hidden = N.length > 0;
$('zoom').hidden = canvas.hidden = !N.length;
readColors();
watchDensity();
rebuild(-1);
`;
