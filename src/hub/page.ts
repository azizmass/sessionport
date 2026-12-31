import { createHash } from 'node:crypto';

/** The hub's page. Only the token changes; session content is fetched as JSON and only ever becomes text nodes. */
export function renderHubPage(token: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="hub-token" content="${token}">
<title>sessionport hub</title>
<style>${STYLE}</style>
</head>
<body>
<header id="side">
<h1>sessionport hub</h1>
<search>
<label for="q">Search sessions</label>
<input id="q" type="search" placeholder=" " autocomplete="off" spellcheck="false" aria-keyshortcuts="/">
<details id="more">
<summary>Filters<span id="active"></span></summary>
<label for="tool">Tool</label><select id="tool"></select>
<label for="model">Model</label><select id="model"></select>
<label for="agent">Agent</label><select id="agent"></select>
<label for="from">Updated from</label><input id="from" type="date">
<label for="to">Updated until</label><input id="to" type="date">
<label for="tag">Tag</label><select id="tag"></select>
<h2 id="cloud-title">Tags</h2>
<div id="cloud" role="group" aria-labelledby="cloud-title"></div>
<p id="no-tags" hidden>No tags yet. To add some: <code>sessionport tag --help</code></p>
</details>
<button type="button" id="clear" hidden>Clear filters</button>
</search>
<div id="indexing" hidden><p id="indexed"></p><progress id="progress" aria-labelledby="indexed"></progress></div>
<details id="errors" hidden><summary></summary><ul></ul></details>
<p id="read-only" hidden>Read-only. Start with <code>--allow-write</code> to import, delete or tag.</p>
</header>
<main id="main">
<p id="problem" role="alert" hidden></p>
<div id="bar">
<div class="line">
<label class="pick"><input type="checkbox" id="all"><span class="sr">Select all on this page</span></label>
<h2 id="heading" tabindex="-1">Sessions</h2>
<p id="count" role="status"></p>
<button type="button" id="prev">Previous</button><button type="button" id="next">Next</button>
</div>
<div class="line" id="bulk" role="group" aria-label="Selected sessions" hidden>
<strong id="selected" role="status"></strong>
<label class="sr" for="bulk-format">Export format</label><select id="bulk-format"></select>
<button type="button" id="bulk-export">Export</button>
<button type="button" id="bulk-delete" class="danger" hidden>Delete…</button>
<button type="button" id="bulk-clear">Clear selection</button>
</div>
</div>
<ul id="list" aria-labelledby="heading"></ul>
<p id="empty">Loading…</p>
</main>
<aside id="preview" aria-label="Session preview" hidden></aside>
<div id="notice" role="region" aria-label="Messages" tabindex="-1" hidden><div id="message" role="status"></div><button type="button" id="dismiss" aria-label="Dismiss message">×</button></div>
<dialog id="confirm" aria-labelledby="confirm-title"></dialog>
<noscript>This page needs JavaScript.</noscript>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--side:#f6f6f6;--text:#191919;--muted:#5a5a5a;--line:#d4d4d4;--edge:#808080;--accent:#1a5fb4;--on:#e3eefb;--danger:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#191919;--side:#222;--text:#efefef;--muted:#adadad;--line:#444;--edge:#8a8a8a;--accent:#8ab8f5;--on:#21344d;--danger:#ff9a90}}
*{box-sizing:border-box}[hidden]{display:none!important}
body{margin:0;height:100vh;display:grid;grid-template:minmax(0,1fr) auto/270px minmax(0,1fr);font:14px/1.45 system-ui,sans-serif;background:var(--bg);color:var(--text)}
body.open{grid-template-columns:270px minmax(0,1fr) minmax(0,1.15fr)}
#side,#main,#preview{overflow:auto;overflow-wrap:anywhere}
#side{padding:16px;background:var(--side);border-right:1px solid var(--line)}
h1{font-size:17px;margin:0 0 10px}h2{font-size:15px;margin:0}p{margin:0}
#side h2{font-size:14px;margin:14px 0 6px}#side p{color:var(--muted);margin:10px 0 4px}#side label{display:block;margin:8px 0 3px}
input,select,button{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--edge);border-radius:6px;padding:5px 9px;max-width:100%}
#side input,#side select{width:100%}
button,select,summary,input[type=checkbox]{cursor:pointer}
button:hover{border-color:var(--text)}button[aria-disabled=true],button:disabled{color:var(--muted);border-color:var(--line);cursor:default}
.danger{color:var(--danger)}
:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
code,pre{font:12.5px/1.5 ui-monospace,monospace}
details{margin-top:12px}summary{font-weight:600}#clear{margin-top:12px}
#cloud{display:flex;flex-wrap:wrap;gap:5px;align-items:center}
#cloud button{border-radius:12px;padding:1px 9px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;position:relative}
#cloud .s1{font-size:12px}#cloud .s2{font-size:13px}#cloud .s3{font-size:15px}#cloud .s4{font-size:17px}#cloud .s5{font-size:19px}
#cloud button[aria-pressed=true]{background:var(--accent);border-color:var(--accent);color:var(--bg)}
progress{width:100%;accent-color:var(--accent)}
#errors ul{max-height:30vh;overflow:auto;padding-left:18px;font-size:13px}
#problem{padding:10px 16px;color:var(--danger);border-bottom:1px solid var(--line)}
#bar{position:sticky;top:0;z-index:2;background:var(--bg);border-bottom:1px solid var(--line)}
.line{display:flex;flex-wrap:wrap;gap:6px 8px;align-items:center;padding:8px 14px 8px 4px}
#count{flex:1;color:var(--muted)}#bulk{padding-left:14px;background:var(--on)}#bulk strong{margin-right:auto}
.pick{display:flex;flex:none;padding:10px;position:relative;z-index:1;cursor:pointer}.pick input{width:16px;height:16px;margin:0;accent-color:var(--accent)}
#list{list-style:none;margin:0;padding:0}#list[aria-busy=true]{opacity:.6}
#list>li{position:relative;display:flex;align-items:flex-start;padding:4px 14px 8px 4px;border-bottom:1px solid var(--line)}
#list>li:hover{background:var(--side)}#list>li.current{background:var(--on)}
.row{flex:1;min-width:0;padding-top:4px}
.title{font-weight:600;text-align:left;background:none;border:0;border-radius:0;padding:0;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2}
.title::after{content:"";position:absolute;inset:0}.title:focus-visible{outline:0}.title:focus-visible::after{outline:2px solid var(--accent);outline-offset:-2px}
.meta{display:flex;flex-wrap:wrap;gap:0 12px;color:var(--muted);font-size:13px}.meta span,.title,.tag,dd,li{unicode-bidi:isolate}
.meta .tool{color:var(--text)}.cwd{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted);font-size:13px}
.snippet{margin-top:3px;padding-left:8px;border-left:3px solid var(--line);display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden}
.tags{display:flex;flex-wrap:wrap;gap:5px;margin:4px 0 0;padding:0;list-style:none}
.tag{border:1px solid var(--line);border-radius:12px;padding:0 9px;font-size:12.5px;max-width:100%}
.tag button{border:0;background:none;padding:2px 4px;margin-right:-6px}
#empty{padding:40px 16px;text-align:center;color:var(--muted)}#empty button{margin-left:8px;color:var(--text)}
#preview{padding:14px 18px;border-left:1px solid var(--line);background:var(--bg)}
#preview .top{display:flex;gap:10px;align-items:flex-start}#preview .top h2{flex:1;min-width:0;font-size:17px}
dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:1px 12px;margin:8px 0;font-size:13px}dt{color:var(--muted)}dd{margin:0}
.actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:8px 0}.actions input{flex:1;min-width:0}
.quiet{color:var(--muted)}.cut{padding:8px 10px;margin:10px 0;background:var(--on);border-radius:6px}
.md{margin-top:12px;border-top:1px solid var(--line)}.md>*{content-visibility:auto;contain-intrinsic-size:auto 40px}
.md p,.md ul,.md ol,.md blockquote{margin:10px 0}.md ul,.md ol{padding-left:26px}.md h3,.md h4,.md h5,.md h6{margin:16px 0 6px;font-size:14px}.md h3{font-size:16px}
.md pre{margin:10px 0;padding:10px;background:var(--side);border:1px solid var(--line);border-radius:6px;white-space:pre-wrap}
.md blockquote{padding-left:10px;border-left:3px solid var(--line);color:var(--muted)}.md hr{border:0;border-top:1px solid var(--line)}a{color:var(--accent)}
#notice{grid-column:1/-1;display:flex;gap:12px;align-items:flex-start;padding:10px 16px;max-height:40vh;overflow:auto;overflow-wrap:anywhere;background:var(--side);border-top:2px solid var(--accent)}
#message{flex:1;min-width:0}#message ul{margin:4px 0;padding-left:18px}#message button{margin-top:4px}
dialog{width:min(520px,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;overflow-wrap:anywhere;color:var(--text);background:var(--bg);border:1px solid var(--edge);border-radius:10px;padding:18px}
dialog::backdrop{background:rgb(0 0 0/.5)}dialog p{margin:10px 0}dialog ul{margin:10px 0;padding-left:20px}dialog .actions{justify-content:flex-end;margin:14px 0 0}dialog input{display:block;margin-top:4px}
@media (max-width:1000px){
body,body.open{display:block;height:auto}#side{border-right:0;border-bottom:1px solid var(--line)}#side,#main{overflow:visible}
#heading{position:absolute;opacity:0;pointer-events:none}body.open{overflow:hidden}#preview{position:fixed;inset:0;z-index:5;border:0}#notice{position:fixed;inset:auto 0 0;z-index:6}
body:has(#notice:not([hidden])) :is(#main,#preview){padding-bottom:42vh}
}
@media (prefers-reduced-motion:no-preference){#list{transition:opacity .15s .1s}}
`;

const SCRIPT = String.raw`
'use strict';
const PAGE = 50, CLOUD = 40, LISTED = 5, MAX_ERRORS = 200, RECENT = 10 * 60 * 1000;
const FILTERS = ['q', 'tool', 'model', 'agent', 'tag', 'from', 'to'];
const SELECTS = { tool: 'tools', model: 'models', agent: 'agents', tag: 'tags' };
const TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'pre', 'code', 'blockquote', 'ul', 'ol', 'li', 'hr', 'br', 'strong', 'em', 'a']);
const $ = (id) => document.getElementById(id);
const token = document.querySelector('meta[name=hub-token]').content;
const narrow = matchMedia('(max-width:1000px)');
const num = (n) => n.toLocaleString('en');
const sessions = (n) => num(n) + (n === 1 ? ' session' : ' sessions');
const keyOf = (s) => JSON.stringify([s.tool, s.id]);
const ref = (s) => ({ tool: s.tool, id: s.id });
const titleOf = (s) => s.title || '(no title)';
const clock = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const when = (ms) => (ms > 0 && ms < 8.64e15 ? clock.format(ms) : 'unknown time');

const F = { q: '', tool: '', model: '', agent: '', tag: '', from: '', to: '', page: 1 };
const selected = new Map(), signatures = {}, problems = { state: '', list: '' };
let state = null, data = null, rows = new Map(), preview = null;
let polling = 0, pollTimer = 0, typing = 0, loading = null, indexing = false, stale = true;

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function button(text, cls) { const node = el('button', text, cls); node.type = 'button'; return node; }
// Live regions speak on every write, so write only what changed.
function setText(node, text) { if (node.textContent !== text) node.textContent = text; }
function changed(name, value) {
  const text = JSON.stringify(value);
  if (signatures[name] === text) return false;
  signatures[name] = text;
  return true;
}

async function api(path, body, signal) {
  let res, json;
  try {
    res = await fetch(path, body === undefined ? { signal } : { method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', 'X-Hub-Token': token }, body: JSON.stringify(body) });
    json = await res.json().catch(() => null);
  } catch (error) {
    throw new Error('Cannot reach the hub. Is it still running?');
  }
  if (res.status === 401) throw new Error('The hub was restarted. Open the link it printed in the terminal.');
  if (!res.ok || !json) throw new Error((json && json.error) || 'The hub answered with an error (' + res.status + ').');
  return json;
}
function problem(source, text) {
  problems[source] = text;
  setText($('problem'), problems.state || problems.list);
  $('problem').hidden = !$('problem').textContent;
  if (!data) $('empty').hidden = !$('problem').hidden;
}
function notice(text, ...nodes) {
  const inside = $('notice').contains(document.activeElement);
  // Shown first: a live region that is still hidden is not announced.
  $('notice').hidden = false;
  $('message').replaceChildren(el('div', text), ...nodes);
  if (inside) $('notice').focus();
}
function failures(list) {
  const ul = el('ul');
  for (const f of list) ul.append(el('li', f.name + ': ' + f.error));
  return list.length ? [ul] : [];
}
/** Runs once at a time and stays focusable, unlike a disabled button. */
function onPress(node, busyText, what, run) {
  node.onclick = async () => {
    if (node.getAttribute('aria-disabled') === 'true') return;
    const text = node.textContent;
    node.setAttribute('aria-disabled', 'true'); node.textContent = busyText;
    try { await run(); } catch (error) { notice(what + ' failed: ' + error.message); }
    node.removeAttribute('aria-disabled'); node.textContent = text;
  };
}

// Filters live in the address, so reload and back work.
function readHash() {
  clearTimeout(typing);
  const params = new URLSearchParams(location.hash.slice(1));
  for (const name of FILTERS) {
    F[name] = params.get(name) || '';
    if (SELECTS[name]) fillSelect(name);
    else { $(name).value = F[name]; F[name] = $(name).value; }
  }
  F.page = Math.min(1e6, Math.max(1, parseInt(params.get('page'), 10) || 1));
}
function writeHash(replace) {
  const params = new URLSearchParams();
  for (const name of FILTERS) if (F[name]) params.set(name, F[name]);
  if (F.page > 1) params.set('page', F.page);
  const hash = params.size ? '#' + params : '';
  if (hash !== location.hash) history[replace ? 'replaceState' : 'pushState'](null, '', location.pathname + location.search + hash);
}
function setFilters(values, replace) {
  clearTimeout(typing);
  Object.assign(F, { q: $('q').value.trim(), page: 1 }, values);
  writeHash(replace);
  load(true);
}
function clearFilters() {
  for (const name of FILTERS) $(name).value = '';
  setFilters(Object.fromEntries(FILTERS.map((name) => [name, ''])));
  $('q').focus();
}
function day(text, next) {
  const [y, m, d] = text.split('-').map(Number);
  // The next midnight minus 1 ms: a day is not always 24 hours.
  return new Date(y, m - 1, d + next).getTime() - next;
}
function renderFilters() {
  const on = FILTERS.filter((name) => F[name]);
  $('clear').hidden = !on.length;
  setText($('active'), on.some((name) => name !== 'q') ? ' (' + on.filter((name) => name !== 'q').length + ' on)' : '');
  for (const name in SELECTS) fillSelect(name);
  renderCloud();
}
function fillSelect(name) {
  const items = (state ? state[SELECTS[name]] : []).map((item) => [item.name, item.name + ' (' + num(item.count) + ')']);
  if (F[name] && !items.some(([value]) => value === F[name])) items.push([F[name], F[name]]);
  fillOptions($(name), [['', 'Any ' + name], ...items]);
  $(name).value = F[name];
}
function fillOptions(select, items) {
  if (select.id && !changed(select.id, items)) return select;
  const value = select.value;
  select.replaceChildren(...items.map(([v, text]) => { const option = el('option', text); option.value = v; return option; }));
  if (items.some(([v]) => v === value)) select.value = value;
  return select;
}
const SEEDS = ['opencode', 'claude', 'codex', 'generic'];
const formats = () => state.formats.map((f) =>
  [f, f === 'json' ? 'JSON' : f === 'markdown' ? 'Markdown' : SEEDS.includes(f) ? 'Seed for ' + f : f]);

function renderCloud() {
  if (!state) return;
  const top = [...state.tags].sort((a, b) => b.count - a.count).slice(0, CLOUD);
  const current = F.tag && !top.some((t) => t.name === F.tag) && state.tags.find((t) => t.name === F.tag);
  if (current) top.push(current);
  if (changed('cloud', top)) {
    const cloud = $('cloud'), focused = cloud.contains(document.activeElement) ? document.activeElement.value : null;
    const most = Math.log(Math.max(2, ...top.map((t) => t.count)));
    cloud.replaceChildren(...top.sort((a, b) => a.name.localeCompare(b.name)).map(({ name, count }) => {
      const node = button(name, 's' + (1 + Math.round((4 * Math.log(Math.max(1, count))) / most)));
      node.value = name; node.title = name + ': ' + sessions(count);
      node.append(el('span', ' (' + sessions(count) + ')', 'sr'));
      node.onclick = () => setFilters({ tag: F.tag === name ? '' : name });
      return node;
    }));
    if (focused !== null) ([...cloud.children].find((b) => b.value === focused) || $('tag')).focus();
  }
  for (const node of $('cloud').children) node.setAttribute('aria-pressed', node.value === F.tag);
  $('no-tags').hidden = state.tags.length > 0;
}

async function poll() {
  clearTimeout(pollTimer);
  if (document.hidden) return;
  const mine = ++polling;
  let next = null;
  // Without a limit, one request that never ends would stop the polling for good.
  try { next = await api('/api/state', undefined, AbortSignal.timeout(20000)); } catch (error) { if (mine === polling) problem('state', error.message); }
  if (mine !== polling) return;
  if (next) { state = next; problem('state', ''); renderState(); }
  pollIn(state && state.index.running ? 2000 : 30000);
  if (!next) return;
  // The end of indexing changes what a search finds even when the sessions stay the same.
  if (state.index.running) indexing = true;
  const indexed = indexing && !state.index.running;
  if (loading || !(indexed || stale || data.revision !== state.revision)) return;
  if (indexed) indexing = false;
  load();
}
function pollIn(ms) { clearTimeout(pollTimer); pollTimer = setTimeout(poll, ms); }

function renderState() {
  const { running, done, total, errors } = state.index;
  $('read-only').hidden = state.allowWrite;
  $('bulk-delete').hidden = !state.allowWrite;
  // A routine look for changes has no total and is over in a moment: nothing to announce.
  $('indexing').hidden = !running || !total;
  setText($('indexed'), 'Indexing ' + num(done) + ' of ' + num(total) + ': search covers what is indexed so far');
  $('progress').max = total || 1; $('progress').value = done;
  $('errors').hidden = !errors.length;
  if (changed('errors', errors)) {
    $('errors').firstElementChild.textContent = num(errors.length) + ' could not be read';
    $('errors').lastElementChild.replaceChildren(...errors.slice(0, MAX_ERRORS).map((text) => el('li', text)),
      ...(errors.length > MAX_ERRORS ? [el('li', 'and ' + num(errors.length - MAX_ERRORS) + ' more')] : []));
  }
  fillOptions($('bulk-format'), formats());
  renderFilters();
  renderEmpty();
}

/** moved: the user asked for another list, so start at its top. Otherwise it is the same one, refreshed in place. */
async function load(moved) {
  if (loading) loading.abort();
  const mine = loading = new AbortController();
  renderFilters();
  const params = new URLSearchParams({ offset: (F.page - 1) * PAGE, limit: PAGE });
  for (const name of FILTERS) if (F[name]) params.set(name, name === 'from' ? day(F.from, 0) : name === 'to' ? day(F.to, 1) : F[name]);
  $('list').setAttribute('aria-busy', 'true');
  let page = null;
  try { page = await api('/api/sessions?' + params, undefined, mine.signal); }
  catch (error) { if (mine === loading) problem('list', error.message); }
  if (mine !== loading) return;
  loading = null;
  $('list').removeAttribute('aria-busy');
  stale = !page;
  if (!page) return pollIn(2000);
  problem('list', '');
  const pages = Math.max(1, Math.ceil(page.total / PAGE));
  if (F.page > pages) { F.page = pages; writeHash(true); return load(moved); }
  data = page;
  renderList();
  if (moved) { if (narrow.matches) { if (scrollY > $('main').offsetTop) $('main').scrollIntoView(); } else $('main').scrollTop = 0; }
  if (state && state.revision !== data.revision) pollIn(2000);
}

function renderList() {
  const first = (F.page - 1) * PAGE + 1;
  setText($('count'), !data.total ? '' : num(first) + '-' + num(first + data.items.length - 1) + ' of ' + num(data.total) +
    (F.q ? ', best match first' : ', newest first'));
  $('prev').setAttribute('aria-disabled', F.page <= 1);
  $('next').setAttribute('aria-disabled', first + PAGE > data.total);
  if (changed('list', data.items)) {
    const active = document.activeElement, inList = $('list').contains(active);
    const [focused, part] = [...rows].flatMap(([key, row]) => (row.open === active ? [key, 'open'] : row.box === active ? [key, 'box'] : []));
    rows = new Map(data.items.map((s) => [keyOf(s), makeRow(s)]));
    $('list').replaceChildren(...[...rows.values()].map((row) => row.li));
    if (inList) (rows.has(focused) ? rows.get(focused)[part] : $('heading')).focus({ preventScroll: true });
    for (const s of data.items) if (selected.has(keyOf(s))) selected.set(keyOf(s), s);
  }
  renderSelection();
  markCurrent();
  renderEmpty();
}
function few(list) { return list.slice(0, 3).join(', ') + (list.length > 3 ? ' +' + (list.length - 3) : ''); }
function makeRow(s) {
  const li = el('li'), pick = el('label', undefined, 'pick'), box = el('input'), row = el('div', undefined, 'row');
  const open = button(titleOf(s), 'title'), meta = el('div', undefined, 'meta');
  box.type = 'checkbox';
  box.onchange = () => { if (box.checked) selected.set(keyOf(s), s); else selected.delete(keyOf(s)); renderSelection(); };
  pick.append(box, el('span', 'Select ' + titleOf(s), 'sr'));
  open.onclick = () => openPreview(s);
  meta.append(el('span', s.tool, 'tool'), el('span', when(s.updatedAt)));
  if (s.models.length) meta.append(el('span', few(s.models)));
  if (s.agents.length) meta.append(el('span', (s.agents.length === 1 ? 'agent: ' : 'agents: ') + few(s.agents)));
  row.append(open, meta);
  if (s.cwd) row.append(el('div', s.cwd, 'cwd'));
  if (s.snippet) row.append(el('div', s.snippet, 'snippet'));
  if (s.tags.length) {
    const tags = el('ul', undefined, 'tags');
    tags.setAttribute('aria-label', 'Tags');
    tags.append(...s.tags.map((tag) => el('li', tag, 'tag')));
    row.append(tags);
  }
  li.append(pick, row);
  return { li, box, open };
}
function renderSelection() {
  let on = 0;
  for (const [key, row] of rows) { row.box.checked = selected.has(key); on += row.box.checked; }
  $('all').checked = on > 0 && on === rows.size;
  $('all').indeterminate = on > 0 && on < rows.size;
  $('all').disabled = !rows.size;
  if (!selected.size && $('bulk').contains(document.activeElement)) $('heading').focus();
  $('bulk').hidden = !selected.size;
  setText($('selected'), selected.size ? num(selected.size) + ' selected' : '');
}
function renderEmpty() {
  const empty = $('empty'), filtered = FILTERS.some((name) => F[name]), running = state && state.index.running;
  if (!data) return;
  empty.hidden = data.total > 0;
  if (empty.hidden) return;
  const text = filtered ? (running ? 'Nothing matches so far. Indexing is still running.' : 'Nothing matches these filters.')
    : running ? 'Still indexing. Sessions will show up here.' : 'No sessions found on this computer.';
  if (!changed('empty', [text, filtered])) return;
  empty.replaceChildren(text);
  if (filtered) { const clear = button('Clear filters'); clear.onclick = clearFilters; empty.append(clear); }
}

function markCurrent() {
  for (const [key, row] of rows) {
    const current = preview !== null && key === keyOf(preview.session);
    row.li.classList.toggle('current', current);
    if (current) row.open.setAttribute('aria-current', 'true'); else row.open.removeAttribute('aria-current');
  }
}
/** On a narrow screen the preview covers the rest, which must then not take focus. */
function cover() {
  $('side').inert = $('main').inert = preview !== null && narrow.matches;
}
function closePreview() {
  if (!preview) return;
  const row = rows.get(keyOf(preview.session));
  preview.request.abort(); preview = null;
  $('preview').hidden = true; $('preview').replaceChildren();
  document.body.classList.remove('open');
  cover(); markCurrent();
  (row ? row.open : $('heading')).focus();
}
function labelled(control, text) { control.setAttribute('aria-label', text); return control; }
function openPreview(s) {
  if (preview) preview.request.abort();
  const mine = preview = { session: s, request: new AbortController() };
  const panel = $('preview'), top = el('div', undefined, 'top'), title = el('h2', titleOf(s)), close = button('Close');
  const info = el('dl'), actions = el('div', undefined, 'actions'), outcome = el('div'), tags = el('div'), body = el('div');
  title.tabIndex = -1; close.onclick = closePreview; top.append(title, close);
  for (const [name, value] of [['Tool', s.tool], ['Updated', when(s.updatedAt)], ['Created', when(s.createdAt)], ['Folder', s.cwd],
    ['Models', s.models.join(', ')], ['Agents', s.agents.join(', ')], ['Id', s.id]]) if (value) info.append(el('dt', name), el('dd', value));

  const format = labelled(fillOptions(el('select'), formats()), 'Export format'), save = button('Export');
  onPress(save, 'Exporting…', 'Export', () => exportSessions([s], format.value));
  actions.append(format, save);
  outcome.setAttribute('role', 'status');
  panel.replaceChildren(top, info, actions);
  if (state.allowWrite) {
    if (state.importers.length) panel.append(importForm(s, outcome));
    if (state.deletable.includes(s.tool)) {
      const remove = button('Delete…', 'danger');
      remove.onclick = () => askDelete([s]);
      actions.append(remove);
    } else actions.append(el('span', 'Sessions of ' + s.tool + ' cannot be deleted here.', 'quiet'));
  }
  panel.append(outcome, tags, body);
  renderTags(s, tags);
  panel.hidden = false; panel.scrollTop = 0;
  document.body.classList.add('open');
  cover(); markCurrent(); title.focus();
  fetchPreview(mine, body);
}
async function fetchPreview(mine, body) {
  body.replaceChildren(el('p', 'Loading the session. A long one can take several seconds.', 'quiet'));
  body.firstChild.setAttribute('role', 'status');
  let result;
  try {
    result = await api('/api/preview?' + new URLSearchParams(ref(mine.session)), undefined, mine.request.signal);
  } catch (error) {
    if (mine !== preview) return;
    const line = el('p', 'Could not load the preview: ' + error.message + ' '), again = button('Try again');
    line.setAttribute('role', 'alert');
    again.onclick = () => { fetchPreview(mine, body); $('preview').querySelector('h2').focus(); };
    line.append(again); body.replaceChildren(line);
    return;
  }
  if (mine !== preview) return;
  const text = el('div', undefined, 'md'), cut = result.shown < result.size;
  text.append(...result.blocks.map(build));
  if (!result.blocks.length) text.append(el('p', 'This session has no text.', 'quiet'));
  body.replaceChildren(text);
  if (cut) {
    body.prepend(el('p', 'Showing the first ' + num(result.shown) + ' of ' + num(result.size) + ' characters. Export has everything.', 'cut'));
    body.append(el('p', 'The preview ends here. Export has everything.', 'cut'));
  }
}
function build(block) {
  if (typeof block === 'string') return document.createTextNode(block);
  const [tag, children, href] = block;
  // Headings go below the panel's own h2.
  const node = el(!TAGS.has(tag) ? 'span' : /^h[1-6]$/.test(tag) ? 'h' + Math.min(6, Number(tag[1]) + 2) : tag);
  if (tag === 'a' && /^https?:\/\//i.test(href)) { node.href = href; node.target = '_blank'; node.rel = 'noopener noreferrer'; }
  node.append(...children.map(build));
  return node;
}

function renderTags(s, box) {
  const list = el('ul', undefined, 'tags');
  list.setAttribute('aria-label', 'Tags');
  let input = null;
  const change = async (add, remove) => {
    try { s.tags = (await api('/api/tags', { ...ref(s), add, remove })).tags; }
    catch (error) { return notice('Changing tags failed: ' + error.message); }
    const typed = add.length ? '' : input.value;
    renderTags(s, box).value = typed;
    poll();
  };
  for (const tag of s.tags) {
    const item = el('li', tag, 'tag');
    if (state.allowWrite) {
      const remove = labelled(button('×'), 'Remove tag ' + tag);
      remove.onclick = () => change([], [tag]);
      item.append(remove);
    }
    list.append(item);
  }
  const refocus = box.contains(document.activeElement);
  box.replaceChildren(...(s.tags.length ? [list] : []));
  if (!state.allowWrite) return null;
  const form = el('form', undefined, 'actions'), add = el('button', 'Add tag');
  input = labelled(el('input'), 'New tag');
  input.placeholder = 'New tag'; input.autocomplete = 'off';
  form.onsubmit = (ev) => { ev.preventDefault(); const tag = input.value.trim(); if (tag) change([tag], []); };
  form.append(input, add);
  box.append(form);
  if (refocus) input.focus();
  return input;
}

function importForm(s, outcome) {
  const line = el('div', undefined, 'actions'), go = button('Import');
  const target = labelled(fillOptions(el('select'), state.importers.map((name) => [name, 'Into ' + name])), 'Import into');
  target.value = state.importers.find((name) => name !== s.tool) || state.importers[0];
  const mode = labelled(fillOptions(el('select'), [['as-is', 'As is'], ['compacted', 'Compacted']]), 'Import mode');
  onPress(go, 'Importing…', 'Import', async () => {
    const result = await api('/api/import', { ...ref(s), target: target.value, mode: mode.value });
    const text = 'Imported ' + num(result.messageCount) + (result.messageCount === 1 ? ' message' : ' messages') + ' into ' + result.target + '.';
    const nodes = [];
    if (result.command) {
      const row = el('div', undefined, 'actions'), field = labelled(el('input'), 'Command that continues the new session'), copy = button('Copy');
      field.readOnly = true; field.value = result.command;
      field.onfocus = () => field.select();
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(field.value); copy.textContent = 'Copied'; }
        catch { field.focus(); copy.textContent = 'Press Ctrl+C'; }
      };
      row.append(field, copy); nodes.push(el('div', 'To continue it, run:'), row);
    }
    // Another session may have been opened meanwhile.
    if (outcome.isConnected) outcome.replaceChildren(el('div', text), ...nodes); else notice(text, ...nodes);
    poll();
  });
  line.append(target, mode, go);
  return line;
}

async function exportSessions(list, to) {
  const names = new Map(list.map((s) => [keyOf(s), titleOf(s)]));
  const result = await api('/api/export', { sessions: list.map(ref), to });
  if (result.exported) {
    const link = el('a');
    link.href = result.url; link.download = result.name;
    document.body.append(link); link.click(); link.remove();
  }
  notice((result.exported ? 'Exported ' + sessions(result.exported) + ' to ' + result.name + '.' : 'Nothing was exported.') +
    (result.failed.length ? ' ' + sessions(result.failed.length) + ' failed:' : ''),
    ...failures(result.failed.map((f) => ({ name: names.get(keyOf(f)) || f.id, error: f.error }))));
}

function askDelete(asked) {
  const list = asked.filter((s) => state.deletable.includes(s.tool));
  const left = asked.filter((s) => !list.includes(s)), tools = [...new Set(left.map((s) => s.tool))].join(', ');
  const excluded = left.length ? sessions(left.length) + ' of ' + tools + ' cannot be deleted here and will be kept.' : '';
  if (!list.length) return notice(excluded);
  const recent = (s) => Date.now() - s.updatedAt < RECENT;
  const open = list.filter(recent).length, many = list.length > 1;
  const dialog = $('confirm'), form = el('form'), title = el('h2', many ? 'Delete ' + sessions(list.length) + '?' : 'Delete this session?');
  const names = el('ul'), actions = el('div', undefined, 'actions'), cancel = button('Cancel'), go = el('button', many ? 'Delete ' + num(list.length) : 'Delete', 'danger');
  title.id = 'confirm-title';
  for (const s of [...list].sort((a, b) => recent(b) - recent(a)).slice(0, LISTED)) {
    const item = el('li', titleOf(s).slice(0, 200));
    if (recent(s)) item.append(el('strong', ' (possibly open)', 'danger'));
    names.append(item);
  }
  if (list.length > LISTED) names.append(el('li', 'and ' + num(list.length - LISTED) + ' more'));
  form.append(title, names);
  if (excluded) form.append(el('p', excluded));
  form.append(el('p', (many ? 'They move' : 'It moves') + ' to a trash folder and can be restored.'),
    el('p', 'If a tool has ' + (many ? 'one of them' : 'it') + ' open, close that tool first, or it may write the session back.'));
  if (open) form.append(el('p', (many ? num(open) + (open === 1 ? ' was' : ' were') : 'It was') + ' updated in the last 10 minutes and may be open now.', 'danger'));
  if (many) {
    const label = el('label', 'Type ' + list.length + ' to confirm'), input = el('input');
    input.inputMode = 'numeric'; input.autocomplete = 'off';
    go.disabled = true;
    input.oninput = () => { go.disabled = input.value.trim() !== String(list.length); };
    label.append(input); form.append(label);
  }
  cancel.onclick = () => dialog.close();
  form.onsubmit = (ev) => { ev.preventDefault(); dialog.close(); remove(list); };
  actions.append(cancel, go); form.append(actions);
  dialog.replaceChildren(form);
  dialog.showModal();
  cancel.focus();
}
async function remove(list) {
  const names = new Map(list.map((s) => [keyOf(s), titleOf(s)]));
  notice('Deleting ' + sessions(list.length) + '…');
  let result;
  try { result = await api('/api/delete', { sessions: list.map(ref), confirm: list.length }); }
  catch (error) { notice('Delete failed: ' + error.message); return poll(); }
  const { deleted, failed, trashDir } = result, undo = button('Undo');
  for (const s of deleted) {
    selected.delete(keyOf(s));
    if (preview && keyOf(preview.session) === keyOf(s)) closePreview();
  }
  renderSelection();
  onPress(undo, 'Restoring…', 'Restore', async () => {
    const back = await api('/api/restore', { trash: deleted.map((s) => s.trash) });
    const title = new Map(deleted.map((s) => [s.trash, names.get(keyOf(s))]));
    notice('Restored ' + sessions(back.restored.length) + '.' + (back.failed.length ? ' ' + sessions(back.failed.length) + ' could not be restored from ' + trashDir + ':' : ''),
      ...failures(back.failed.map((f) => ({ name: title.get(f.trash) || f.trash, error: f.error }))));
    poll();
  });
  notice((deleted.length ? 'Moved ' + sessions(deleted.length) + ' to ' + trashDir + '.' : 'Nothing was deleted.') +
    (failed.length ? ' ' + sessions(failed.length) + ' failed:' : ''),
    ...failures(failed.map((f) => ({ name: names.get(keyOf(f)) || f.id, error: f.error }))), ...(deleted.length ? [undo] : []));
  if (deleted.length) undo.focus();
  poll();
}

$('q').oninput = () => { clearTimeout(typing); typing = setTimeout(() => { if ($('q').value.trim() !== F.q) setFilters({}, true); }, 250); };
for (const name of FILTERS.slice(1)) $(name).onchange = () => setFilters({ [name]: $(name).value });
$('clear').onclick = clearFilters;
for (const [id, step] of [['prev', -1], ['next', 1]]) $(id).onclick = () => {
  if (!data || F.page + step < 1 || (F.page + step - 1) * PAGE >= data.total) return;
  F.page += step; writeHash(); load(true);
};
$('all').onchange = () => {
  for (const s of data.items) if ($('all').checked) selected.set(keyOf(s), s); else selected.delete(keyOf(s));
  renderSelection();
};
onPress($('bulk-export'), 'Exporting…', 'Export', () => exportSessions([...selected.values()], $('bulk-format').value));
$('bulk-delete').onclick = () => askDelete([...selected.values()]);
$('bulk-clear').onclick = () => { selected.clear(); renderSelection(); };
$('dismiss').onclick = () => { $('notice').hidden = true; $('message').replaceChildren(); (preview ? $('preview').querySelector('h2') : $('heading')).focus(); };

addEventListener('keydown', (ev) => {
  if ($('confirm').open || ev.ctrlKey || ev.metaKey || ev.altKey || ev.isComposing) return;
  // Escape first clears the search or closes the calendar.
  if (ev.key === 'Escape' && !ev.target.closest('[type=date],[type=search]:not(:placeholder-shown)')) closePreview();
  if (ev.key === '/' && !ev.target.closest('input:not([type=checkbox]),select')) { ev.preventDefault(); if (narrow.matches) closePreview(); $('q').focus(); $('q').select(); }
});
addEventListener('hashchange', () => { readHash(); load(true); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
function layout() { $('more').open = !narrow.matches; cover(); }
narrow.addEventListener('change', layout);
layout();
readHash();
poll();
`;

const hash = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

/** CSP sources that allow this page's own script and style, and nothing else. */
export const SCRIPT_HASH = hash(SCRIPT);
export const STYLE_HASH = hash(STYLE);
