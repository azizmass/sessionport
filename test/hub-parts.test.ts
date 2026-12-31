import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { parseMarkdown, type Block } from '../src/hub/markdown.js';
import { isLoopback } from '../src/hub/server.js';
import { TAR_END, tarEntry } from '../src/hub/tar.js';

const links = (blocks: Block[]): string[] =>
  blocks.flatMap((b) => (typeof b === 'string' ? [] : [...(b[2] ? [b[2]] : []), ...links(b[1])]));

describe('hub markdown', () => {
  it('parses what sessions contain', () => {
    expect(parseMarkdown('# Title #\n\nSome **bold** and *thin* `a*b*`\nnext\n\n---\n\n> quoted\n\n```ts\n# no\n```')).toEqual([
      ['h1', ['Title']],
      ['p', ['Some ', ['strong', ['bold']], ' and ', ['em', ['thin']], ' ', ['code', ['a*b*']], ['br', []], 'next']],
      ['hr', []],
      ['blockquote', [['p', ['quoted']]]],
      ['pre', [['code', ['# no']]]],
    ]);
    expect(parseMarkdown('- one\n  - two\n- three\n\n1. x')).toEqual([
      ['ul', [['li', [['p', ['one']], ['ul', [['li', [['p', ['two']]]]]]]], ['li', [['p', ['three']]]]]],
      ['ol', [['li', [['p', ['x']]]]]],
    ]);
  });

  it('keeps HTML as text and links only to the web', () => {
    const html = '<script>alert(1)</script> <img src=x onerror=alert(1)>';
    expect(parseMarkdown(html)).toEqual([['p', [html]]]);
    const text = '[a](javascript:alert(1)) [b](JaVaScRiPt:alert) [c](data:text/html,x) [d](file:///etc/passwd) [e](//evil.example/x) ![f](https://e.example/i.png)';
    expect(links(parseMarkdown(text))).toEqual(['https://e.example/i.png']);
  });

  it('ends on hostile input, quickly', () => {
    const start = performance.now();
    for (const text of ['*', '**a', '[', '`', '![', '> ', '- ', '#', '[a](', '\n', '(', '"', 'https://', '~'].map((s) => s.repeat(40_000))) {
      parseMarkdown(text);
      parseMarkdown(`${text}\n${text}`);
    }
    for (const gap of ['# \u2028x', '# a x', '# a \r', '- - x', '> - 1. x']) {
      parseMarkdown(gap.replace(/ (?=\S*$)/, ' '.repeat(100_000)));
    }
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe('hub tar', () => {
  it('writes archives tar can read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-tar-'));
    try {
      const big = Buffer.alloc(70_000, 'x');
      const path = join(dir, 'a.tar');
      writeFileSync(path, Buffer.concat([...tarEntry('a.md', Buffer.from('hi'), 1.7e12), ...tarEntry('big', big, NaN), TAR_END]));
      expect(execFileSync('tar', ['-xOf', path, 'a.md']).toString()).toBe('hi');
      expect(execFileSync('tar', ['-xOf', path, 'big']).equals(big)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

it('tells loopback addresses from others', () => {
  expect(['127.0.0.1', '127.8.8.8', '::1', 'localhost'].every(isLoopback)).toBe(true);
  expect(['0.0.0.0', '::', '192.168.1.2', '127.0.0.1.evil.example', 'example.com', ''].some(isLoopback)).toBe(false);
});
