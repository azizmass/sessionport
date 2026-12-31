/**
 * Session text is untrusted, so markdown never becomes an HTML string: it is parsed
 * into this tree and the page builds each element itself, from this fixed set of tags.
 */
export type Block = string | [tag: Tag, children: Block[], href?: string];

export type Tag =
  | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
  | 'p' | 'pre' | 'code' | 'blockquote' | 'ul' | 'ol' | 'li' | 'hr' | 'br' | 'strong' | 'em' | 'a';

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(?=\S)([^]*)/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])[ \t]+/;
const MAX_DEPTH = 8;

const startsBlock = (line: string) =>
  !line.trim() || FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line);

export function parseMarkdown(text: string): Block[] {
  return blocks(text.split(/\r?\n/), 0);
}

/** `Title ##` -> `Title`. A loop, as a regular expression for this gets slow on long runs of spaces. */
function withoutClosing(title: string): string {
  const text = title.trimEnd();
  let end = text.length;
  while (text[end - 1] === '#') end--;
  return end < text.length && /\s/.test(text[end - 1] ?? ' ') ? text.slice(0, end).trimEnd() : text;
}

function blocks(lines: string[], depth: number): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
      const start = ++i;
      const closes = (l: string) => {
        const end = l.trim();
        return end.length >= fence[1].length && end === fence[1][0].repeat(end.length);
      };
      while (i < lines.length && !closes(lines[i])) i++;
      out.push(['pre', [['code', [lines.slice(start, i).join('\n')]]]]);
      i++;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      out.push([`h${heading[1].length}` as Tag, inline(withoutClosing(heading[2]))]);
      i++;
      continue;
    }

    if (RULE.test(line)) {
      out.push(['hr', []]);
      i++;
      continue;
    }

    if (depth < MAX_DEPTH && QUOTE.test(line)) {
      const start = i;
      while (i < lines.length && QUOTE.test(lines[i])) i++;
      out.push(['blockquote', blocks(lines.slice(start, i).map((l) => l.replace(QUOTE, '')), depth + 1)]);
      continue;
    }

    const item = ITEM.exec(line);
    if (depth < MAX_DEPTH && item) {
      const ordered = /\d/.test(item[2]);
      const items: Block[] = [];
      while (i < lines.length) {
        const next = ITEM.exec(lines[i]);
        if (!next || /\d/.test(next[2]) !== ordered || RULE.test(lines[i])) break;
        const indent = next[0].length;
        const body = [lines[i].slice(indent)];
        i++;
        // What is indented belongs to the item, and so does the text right after it.
        while (i < lines.length && (/^(?: {2,}|\t)\S/.test(lines[i]) || !startsBlock(lines[i]))) {
          body.push(lines[i].replace(new RegExp(`^(?:\\t| {1,${indent}})`), ''));
          i++;
        }
        items.push(['li', blocks(body, depth + 1)]);
        if (!lines[i]?.trim() && ITEM.test(lines[i + 1] ?? '')) i++;
      }
      out.push([ordered ? 'ol' : 'ul', items]);
      continue;
    }

    const start = i++;
    while (i < lines.length && !startsBlock(lines[i])) i++;
    out.push(['p', inline(lines.slice(start, i).join('\n'))]);
  }
  return out;
}

// Each alternative is bounded and cannot backtrack across lines, so a long line stays cheap.
const INLINE =
  /(?<!`)(`{1,20})([^`\n]+)\1(?!`)|\*\*([^*\n]{1,2000})\*\*|(?<![\w*])\*([^*\s][^*\n]{0,2000})\*(?![\w*])|!?\[([^[\]\n]{0,1000})\]\(([^()\s]{1,2000})(?: "[^"\n]{0,300}")?\)|(https?:\/\/[^\s<>"'`()[\]]{1,2000})|(\n)/g;

function inline(text: string): Block[] {
  const out: Block[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const [whole, , code, strong, em, label, target, url, newline] = match;
    if (match.index > last) out.push(text.slice(last, match.index));
    last = match.index + whole.length;
    if (code !== undefined) out.push(['code', [code]]);
    else if (strong !== undefined) out.push(['strong', inline(strong)]);
    else if (em !== undefined) out.push(['em', inline(em)]);
    else if (newline) out.push(['br', []]);
    else if (url) out.push(link(url, url));
    // An image becomes a link to it: loading it would tell its server the session was opened.
    else out.push(link(target, label || target, whole));
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function link(target: string, label: string, otherwise = label): Block {
  try {
    const { protocol, href } = new URL(target);
    if (protocol === 'http:' || protocol === 'https:') return ['a', [label], href];
  } catch {
    // a relative path, which leads nowhere here
  }
  return otherwise;
}
