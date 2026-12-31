import { builtinModules } from 'module';
import { extname } from 'path';
import { callInput, patchText } from '../ir/files.js';
import { isSystemCommand } from '../ir/normalize.js';
import type { SessionIR, ToolCallPart } from '../ir/types.js';

const STOPWORDS = new Set(
  `a able about above actually add added after again against all already also always am an and another any anything
  are around as ask at available away back based be because been before being below best better between both but by
  call can cannot change changed changes check come complete continue correct could create current currently did
  different do does doing done dont down during each either else empty end ensure enough etc even every everything
  example exactly existing explain few file files find fine first fix fixed following follow for found from full get
  give given go going good got great had has have having he hello help her here hey hi him his how however i if in
  include including instead into is issue issues it its itself job just keep know last later least less let like line
  lines list little long look looks made make making many may maybe me mean might mode more most much must my name
  need needed needs never new next no non none not nothing now number of off ok okay old on once one only open or
  order other our out over own part per please possible problem project properly put question read ready really
  related remove report result results return right run running same say see seems send session set she should show
  similar simple since single small so some something start started state step still stop such sure take task tell
  text than thank thanks that the their them then there these they thing things think this those through time to
  today together too true false try two type under until up update updated us use used user uses using value very
  via want was way we well were what when where whether which while who why will with within without wont work
  worked working works would write written wrong yes yet you your yours`.split(/\s+/),
);

/** Characters of one message that count towards topics: beyond this it is a pasted log, not a request. */
const TOPIC_CHARS = 4000;

/**
 * Words the user typed, by how often. Code, tags, URLs and paths are dropped first:
 * they name things, but the file and package nodes already carry those.
 */
export function topicWords(session: SessionIR, title: string): Map<string, number> {
  const counts = new Map<string, number>();
  const add = (raw: string, weight: number) => {
    const text = raw
      .slice(0, TOPIC_CHARS)
      .replace(/```[\s\S]*?(?:```|$)/g, ' ')
      .replace(/<([\w-]+)[^<>]*>[\s\S]*?<\/\1>/g, ' ')
      .replace(/<[^<>]*>/g, ' ')
      .replace(/\S*[\\/]\S*/g, ' ')
      .replace(/['’](?:s|t|re|ve|ll|d|m)\b/gi, '')
      .toLowerCase();
    for (const [word] of text.matchAll(/\p{L}[\p{L}\p{N}]*(?:-[\p{L}\p{N}]+)*/gu)) {
      if (word.length < 3 || word.length > 24 || STOPWORDS.has(word)) continue;
      counts.set(word, (counts.get(word) ?? 0) + weight);
    }
  };
  add(title, 3);
  for (const message of session.messages) {
    if (message.role !== 'user') continue;
    for (const part of message.parts) {
      if (part.kind === 'text' && !isSystemCommand(part.text)) add(part.text, 1);
    }
  }
  return counts;
}

const PACKAGE_NAME = /^(?=.*[a-z])(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;
const GO_MODULE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[\w./-]+$/i;
const ARCHIVE_OR_LIST = /\.(?:txt|toml|json|ya?ml|tgz|gz|whl|zip|lock|git)$/i;
// Only at the start of a command, so prose such as "run npm install to ..." does not count.
const INSTALL =
  /(?:^|[;&|(\n"'`]|\\n)[ \t]*(?:sudo +)?(?:(?:npm|pnpm|yarn|bun)(?: +--?[\w-]+(?:=\S+| +[^\s-]\S*)?){0,4} +(?:install|i|add)|(?:python3? +-m +|uv +)?pip3? +install|(?:uv|poetry|cargo) +add|go +get|gem +install|composer +require)((?: +[^\s;&|<>()\\,{}]+)+)/g;
const FLAGS_WITH_VALUE = new Set(
  `-r --requirement -c --constraint -e --editable -i --index-url --extra-index-url --prefix -C --registry --target
  -t --filter --python -F --features --cwd --group --extra --version -v`.split(/\s+/),
);

export function installedPackages(command: string): string[] {
  const found = new Set<string>();
  for (const [, args] of command.matchAll(INSTALL)) {
    const tokens = args.trim().split(/ +/);
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].startsWith('#')) break;
      if (tokens[i].startsWith('-')) {
        if (FLAGS_WITH_VALUE.has(tokens[i])) i++;
        continue;
      }
      const bare = tokens[i].replace(/^["'`]/, '');
      // `sh -c "npm i x"`: a quote that closes without opening here ends the command.
      const last = bare === tokens[i] && /["'`]/.test(bare);
      const name = bare
        .replace(/["'`].*$/, '')
        .replace(/(?!^)(?:@|[=~!^[]).*$/, '')
        .toLowerCase();
      if ((PACKAGE_NAME.test(name) || GO_MODULE.test(name)) && !ARCHIVE_OR_LIST.test(name)) found.add(name);
      if (last) break;
    }
  }
  return [...found];
}

const JS_FILE = /^\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const JS_IMPORT = /\b(?:from|import|require\(|import\()\s*(['"])([^'"\s]+)\1/g;
const PY_IMPORT = /^[ \t]*(?:from[ \t]+([A-Za-z_]\w*)(?:\.[\w.]*)?[ \t]+import\b|import[ \t]+([A-Za-z_]\w*))/gm;
const PY_STDLIB = new Set(
  `__future__ abc argparse array ast asyncio base64 bisect builtins calendar collections concurrent configparser
  contextlib copy csv ctypes dataclasses datetime decimal difflib email enum errno fcntl fnmatch fractions functools
  gc getpass glob gzip hashlib heapq hmac html http importlib inspect io ipaddress itertools json logging math
  mimetypes multiprocessing operator os pathlib pickle platform pprint queue random re secrets select shlex shutil
  signal smtplib socket sqlite3 ssl stat statistics string struct subprocess sys tarfile tempfile textwrap threading
  time timeit tomllib traceback types typing unittest urllib uuid warnings weakref xml zipfile zlib zoneinfo`.split(
    /\s+/,
  ),
);

/** Packages a source file imports. In Python that includes the project's own modules, which look the same. */
export function importedPackages(file: string, code: string): string[] {
  const ext = extname(file).toLowerCase();
  const found = new Set<string>();
  if (JS_FILE.test(ext)) {
    for (const [, , specifier] of code.matchAll(JS_IMPORT)) {
      const name = specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/');
      if (PACKAGE_NAME.test(name) && !builtinModules.includes(name)) found.add(name.toLowerCase());
    }
  } else if (ext === '.py') {
    for (const match of code.matchAll(PY_IMPORT)) {
      const name = match[1] ?? match[2];
      if (!PY_STDLIB.has(name)) found.add(name.toLowerCase());
    }
  }
  return [...found];
}

/** Code a tool call writes, per file. A patch counts only its added lines. */
export function writtenCode(call: ToolCallPart, modified: string[]): { file: string; code: string }[] {
  const patch = patchText(call);
  if (patch) {
    return patch.split(/^\*\*\* (?:Add|Update) File: /m).slice(1).map((section) => {
      const lines = section.split('\n');
      const added = lines.filter((l) => l.startsWith('+')).map((l) => l.slice(1));
      return { file: lines[0].trim(), code: added.join('\n') };
    });
  }
  if (!modified.length) return [];
  const input = callInput(call);
  const edits = Array.isArray(input.edits) ? input.edits : [];
  const code = [input, ...edits]
    .flatMap((e) => [e?.content, e?.new_string, e?.newString, e?.new_source])
    .filter((v) => typeof v === 'string')
    .join('\n');
  return [{ file: modified[0], code }];
}

/** Packages one tool call installs, or imports in the code it writes. */
export function callPackages(call: ToolCallPart, modified: string[]): { names: string[]; pythonImports: string[] } {
  const names: string[] = [];
  const pythonImports: string[] = [];
  const input = callInput(call);

  // Codex runs shell commands from a bare script, or an argv array: ["bash", "-lc", "npm i x"].
  const script = Object.keys(input).length || modified.length ? undefined : call.input;
  for (const command of [script, input.command, input.cmd].flat()) {
    if (typeof command === 'string') names.push(...installedPackages(command));
  }

  for (const { file, code } of writtenCode(call, modified)) {
    (file.endsWith('.py') ? pythonImports : names).push(...importedPackages(file, code));
  }
  return { names: [...new Set(names)], pythonImports: [...new Set(pythonImports)] };
}

/** Error class names a tool printed, as in `TypeError: x is not a function`. Some results are JSON, hence the `\\n`. */
export function errorTypes(output: string): string[] {
  const found = new Set<string>();
  for (const [, name] of output.matchAll(/(?:^|[^\w$]|\\n)([A-Z][A-Za-z0-9]*(?:Error|Exception)):[ \t]+\S/gm)) found.add(name);
  return [...found];
}
