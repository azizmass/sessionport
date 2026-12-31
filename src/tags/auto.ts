import { importedPackages, installedPackages, writtenCode } from '../graph/extract.js';
import { callFiles, callInput, touchedFiles } from '../ir/files.js';
import { isPlaceholderTitle, typedText } from '../ir/normalize.js';
import type { SessionIR, ToolCallPart } from '../ir/types.js';

/** "tag: name name ..." rows as name -> tag. A Map, because names come from untrusted session text. */
function table(rows: string): Map<string, string> {
  return new Map(
    rows.trim().split('\n').flatMap((row) => {
      const [tag, names] = row.trim().split(': ');
      return names.split(' ').map((name): [string, string] => [name, tag]);
    }),
  );
}

const LANGUAGES = table(`
  typescript: ts tsx mts cts
  javascript: js jsx mjs cjs
  python: py ipynb
  go: go
  rust: rs
  java: java
  kotlin: kt kts
  swift: swift
  ruby: rb
  php: php
  csharp: cs
  cpp: cpp cc cxx hpp
  c: c h
  dart: dart
  scala: scala
  elixir: ex exs
  lua: lua
  r: r
  shell: sh bash zsh
  sql: sql
  html: html htm
  css: css scss sass less
`);

/** Packages, as imported or as named in a manifest or an install command. "@scope/" covers a whole scope. */
const PACKAGES = table(`
  react: react react-dom
  react-native: react-native expo
  nextjs: next
  vue: vue
  nuxt: nuxt
  svelte: svelte @sveltejs/
  angular: @angular/
  astro: astro
  express: express
  fastify: fastify
  nestjs: @nestjs/
  hono: hono
  django: django djangorestframework
  flask: flask
  fastapi: fastapi
  sqlalchemy: sqlalchemy sqlmodel alembic
  pydantic: pydantic
  celery: celery
  prisma: prisma @prisma/
  drizzle: drizzle-orm drizzle-kit
  tailwind: tailwindcss @tailwindcss/
  vite: vite
  webpack: webpack
  vitest: vitest
  jest: jest ts-jest @jest/
  playwright: playwright playwright-core @playwright/
  puppeteer: puppeteer puppeteer-core
  cypress: cypress
  pytest: pytest
  electron: electron electron-builder
  threejs: three
  postgres: pg postgres psycopg psycopg2 psycopg2-binary asyncpg
  mysql: mysql mysql2 pymysql
  sqlite: better-sqlite3 sqlite3 aiosqlite
  redis: redis ioredis
  mongodb: mongodb mongoose pymongo
  supabase: supabase @supabase/
  graphql: graphql @apollo/
  pytorch: torch torchvision
  tensorflow: tensorflow
  scikit-learn: sklearn scikit-learn
  pandas: pandas
  numpy: numpy
  langchain: langchain langchain-core langchain_core langgraph @langchain/
  openai: openai
  anthropic: anthropic @anthropic-ai/
  stripe: stripe
`);

/** Programs whose name is not also a package above. */
const PROGRAMS = table(`
  nextjs: create-next-app
  nuxt: nuxi
  angular: ng
  nestjs: nest
  django: manage.py django-admin
  docker: docker docker-compose
  kubernetes: kubectl helm minikube
  terraform: terraform tofu
  postgres: psql pg_dump pg_restore createdb
  mysql: mysqldump
  redis: redis-cli redis-server
  mongodb: mongosh mongod
  aws: aws
  gcloud: gcloud
  cloudflare: wrangler
  vercel: vercel
  ffmpeg: ffmpeg ffprobe
`);

/** Files that only exist for one tool: changing one is proof on its own. */
const TOOL_FILES: [RegExp, string][] = [
  [/(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/, 'github-actions'],
  [/(^|\/)(Dockerfile[^/]*|(docker-)?compose[^/]*\.ya?ml)$/, 'docker'],
  [/\.tf$/, 'terraform'],
  [/\.prisma$/, 'prisma'],
  [/\.vue$/, 'vue'],
  [/\.svelte$/, 'svelte'],
  [/\.(graphql|gql)$/, 'graphql'],
  [/(^|\/)tailwind\.config\.\w+$/, 'tailwind'],
];

const VENDORED =
  /(^|\/)(node_modules|vendor|dist|build|target|\.next|\.git|\.?venv|site-packages|__pycache__)\//;

const SHELLS = new Set(['bash', 'shell', 'exec', 'exec_command', 'shell_command', 'local_shell', 'run_command']);
/** Words that only lead to the program that really runs. */
const WRAPPERS = new Set(
  ('sudo env time timeout nohup exec command then do else if while ! { npx bunx run dlx tool x ' +
    'npm pnpm yarn bun uv poetry pipenv python python3 node').split(' '),
);

/** Looking whether a tool is there is not using it. */
const PROBE = /^(ps|images|info|version|help|--version|--help|-v|-V)$/;

// Limits on the text looked at, per call and per message: sessions reach hundreds of MB.
const MAX_SCAN = 64_000;
const MAX_PROMPT = 600;

const extension = (path: string) => /\.(\w+)$/.exec(path)?.[1].toLowerCase() ?? '';

function languageTags(session: SessionIR): string[] {
  const { read, modified } = touchedFiles(session);
  const changed = new Set(modified);
  const all = new Map<string, number>();
  const edited = new Set<string>();
  for (const path of new Set([...modified, ...read])) {
    const lang = LANGUAGES.get(extension(path));
    if (!lang || VENDORED.test(path) || /\.config\.\w+$/.test(path)) continue;
    all.set(lang, (all.get(lang) ?? 0) + 1);
    if (changed.has(path)) edited.add(lang);
  }
  const total = [...all.values()].reduce((a, b) => a + b, 0);
  return [...all]
    .filter(([lang, n]) => n >= 3 || (edited.has(lang) && n >= total / 10))
    .sort((a, b) => b[1] - a[1])
    .map(([lang]) => lang);
}

/** The shell commands a call runs. */
function commands(call: ToolCallPart): string[] {
  if (!SHELLS.has(call.name.toLowerCase())) return [];
  const input = callInput(call);
  const command = input.command ?? input.cmd;
  if (typeof command === 'string') return [command];
  // ["bash", "-lc", "npm test"]: the script is the last word; other argvs are one command
  if (Array.isArray(command)) return [/^-\w*c$/.test(String(command[1])) ? String(command[2]) : command.join(' ')];
  if (typeof call.input !== 'string') return [];
  // Codex: await tools.exec_command({"cmd":"pwd && ls"})
  const script = call.input.slice(0, MAX_SCAN);
  return [...script.matchAll(/\bcmd["']?\s{0,9}:\s{0,9}("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/g)].map((m) =>
    m[1].slice(1, -1).replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c)),
  );
}

/** Split a script into simple commands, without comments, heredoc bodies and quoted prose. */
function simpleCommands(script: string): string[][] {
  const lines: string[] = [];
  let heredocEnd: string | undefined;
  for (const line of script.slice(0, MAX_SCAN).replace(/\\\n/g, ' ').split('\n')) {
    if (heredocEnd !== undefined) {
      if (line.trim() === heredocEnd) heredocEnd = undefined;
    } else if (!line.trimStart().startsWith('#')) {
      lines.push(line);
      heredocEnd = /<<-?\s?["']?(\w+)/.exec(line)?.[1];
    }
  }
  return lines
    .join('\n')
    // No `$` after the second one: a lone backslash at the end would make it rescan from every quote.
    .replace(/'[^']*(?:'|$)|"(?:[^"\\]|\\[^])*"?/g, (quoted) => {
      const text = quoted.slice(1, -1);
      return /^[\w@./:=<>~^,[\]-]+$/.test(text) ? text : '_';
    })
    .replace(/\s#.*/g, '')
    .split(/[\n;|&()]+/)
    .map((command) => command.trim().split(/\s+/));
}

function packageTag(name: string): string | undefined {
  const [full, scope] = /^(@[\w.-]+\/)?[\w-]+/.exec(name.toLowerCase()) ?? [''];
  return PACKAGES.get(full) ?? (scope && PACKAGES.get(scope));
}

interface Evidence {
  /** Enough alone: an install, a manifest dependency, a tool's own file. */
  strong: (string | undefined)[];
  weak: (string | undefined)[];
}

function commandEvidence(words: string[], out: Evidence): void {
  // without NAME=value, which hides the start of the command
  const installed = installedPackages(words.slice(words.findIndex((w) => !/^\w+=/.test(w))).join(' '));
  if (installed.length > 0) {
    out.strong.push(...installed.map(packageTag));
    return;
  }
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    // wrappers, their flags, "timeout 60", and NAME=value
    if (WRAPPERS.has(word) || /^(-|\d+[smh]?$|\w+=)/.test(word)) continue;
    if (PROBE.test(words[i + 1])) return;
    const program = word.slice(word.lastIndexOf('/') + 1).replace(/@.*/, '');
    out.weak.push(PROGRAMS.get(program) ?? PACKAGES.get(program));
    return;
  }
}

/** How each manifest names a dependency. */
const MANIFESTS = new Map<string, RegExp>([
  ['package.json', /"([^"\s]{1,100})"\s{0,9}:\s{0,9}"(?:[\^~<>=*\d]|workspace:|latest)/g],
  ['requirements.txt', /^([\w-]{1,100})/gm],
  ['pyproject.toml', /(?:^[ \t]{0,40}|["'])([\w-]{1,100})/gm],
]);

function writtenEvidence(path: string, text: string, out: Evidence): void {
  if (VENDORED.test(path)) return;
  const manifest = MANIFESTS.get(path.slice(path.lastIndexOf('/') + 1));
  if (manifest) out.strong.push(...[...text.matchAll(manifest)].map((m) => packageTag(m[1])));
  else out.weak.push(...importedPackages(path, text).map(packageTag));
}

function toolTags(session: SessionIR): string[] {
  const score = new Map<string, number>();
  const add = (tags: (string | undefined)[], points: number) => {
    // one call is one piece of evidence, however often it names the tool
    for (const tag of new Set(tags)) if (tag) score.set(tag, (score.get(tag) ?? 0) + points);
  };
  for (const message of session.messages) {
    for (const call of message.parts) {
      if (call.kind !== 'tool_call') continue;
      const found: Evidence = { strong: [], weak: [] };
      for (const script of commands(call)) {
        for (const words of simpleCommands(script)) commandEvidence(words, found);
      }
      const { modified } = callFiles(call);
      for (const { file, code } of writtenCode(call, modified)) writtenEvidence(file, code.slice(0, MAX_SCAN), found);
      for (const path of modified) {
        if (VENDORED.test(path)) continue;
        for (const [file, tag] of TOOL_FILES) if (file.test(path)) found.strong.push(tag);
      }
      add(found.strong, 2);
      add(found.weak, 1);
    }
  }
  return [...score].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).map(([tag]) => tag);
}

/** What the user asks to be done, and what it is done to. Both words together state the task. */
const TASKS: [tag: string, action: RegExp, object: RegExp][] = [
  [
    'debugging',
    /\b(fix|fixes|fixing|debug|debugging|solve|troubleshoot|investigate|diagnose)\b/gi,
    /\b(bugs?|errors?|crash(es|ed|ing)?|broken|fail(s|ed|ing|ures?)?|exceptions?|not working|(doesn'?t|don'?t|won'?t) work)\b/gi,
  ],
  [
    'refactoring',
    /\b(refactor(ing|ed)?|simplify|restructure|clean ?up|deduplicate)\b/gi,
    /\b(code(base)?|modules?|components?|functions?|class(es)?|files?|duplicat\w{1,9}|structure)\b/gi,
  ],
  [
    'feature',
    /\b(add|implement|build|create|develop)\b/gi,
    /\b(features?|commands?|endpoints?|support|buttons?|pages?|screens?|options?|apps?|website|components?|dashboard|integration)\b/gi,
  ],
  [
    'testing',
    /\b(write|add|run|create|increase|improve|fix)\b/gi,
    /\b((unit|e2e|integration|regression|end-to-end) tests?|test (suite|coverage|cases?)|tests)\b/gi,
  ],
  [
    'docs',
    /\b(write|update|add|improve|create|fix|rewrite)\b/gi,
    /\b(readme(\.md)?|docs|documentation|changelog|docstrings?)\b/gi,
  ],
  [
    'review',
    // "fix the review findings" is not a review
    /\b(review|reviewing|audit)\b(?! (findings|fixes|comments|feedback))/gi,
    /\b(prs?|pull requests?|diff|code(base)?|changes|commits?|branch)\b/gi,
  ],
];

/** "do not run the tests" asks for no testing. */
const NEGATED = /\b(?:do not|don'?t|never|without)\s(?!work)[^.\n]*/gi;
/** How far apart, within a sentence, the two words may be: "add a ... button", but only "PR review". */
const MAX_GAP = 30;
const MAX_GAP_REVERSED = 10;

/** Tasks a text asks for, in the order it states them. */
function statedTasks(text: string): string[] {
  const asked = text.slice(0, MAX_PROMPT).replace(NEGATED, '');
  return TASKS.map(([tag, action, object]) => ({ tag, at: firstNear(asked, action, object) }))
    .filter(({ at }) => at >= 0)
    .sort((a, b) => a.at - b.at)
    .map(({ tag }) => tag);
}

/** Where `action` and `object` first occur close together in one sentence, or -1. */
function firstNear(text: string, action: RegExp, object: RegExp): number {
  const objects = [...text.matchAll(object)];
  for (const a of text.matchAll(action)) {
    for (const o of objects) {
      const [first, last, max] = a.index < o.index ? [a, o, MAX_GAP] : [o, a, MAX_GAP_REVERSED];
      const gap = text.slice(first.index + first[0].length, last.index);
      if (gap.length <= max && !/[.!?]\s|\n/.test(gap)) return first.index;
    }
  }
  return -1;
}

function taskTags(session: SessionIR): string[] {
  const prompts = session.messages
    .filter((m) => m.role === 'user')
    .map((m) =>
      typedText(m.parts.map((p) => (p.kind === 'text' ? p.text.slice(0, MAX_SCAN) : '')).join('\n')).slice(0, MAX_PROMPT),
    )
    .filter(Boolean);
  const opening = [isPlaceholderTitle(session.title) ? '' : session.title, prompts[0] ?? ''].map(statedTasks);

  const score = new Map<string, number>();
  const add = (tag: string, points: number) => score.set(tag, (score.get(tag) ?? 0) + points);
  // The first task an opening states is what the session is for; what follows is often instructions.
  for (const [first] of opening) if (first) add(first, 2);
  for (const prompt of prompts) statedTasks(prompt).forEach((tag) => add(tag, 1));

  return [...score]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([tag]) => tag);
}

/** Tags that follow from what a session did and was asked, without a model. */
export function autoTags(session: SessionIR): string[] {
  return [...new Set([...languageTags(session), ...toolTags(session), ...taskTags(session)])];
}
