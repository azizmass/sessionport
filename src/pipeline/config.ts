import { homedir } from 'os';
import { dirname, resolve } from 'path';
import { isAlias, isMap, isSeq, LineCounter, parseDocument } from 'yaml';
import type { Document } from 'yaml';
import { z } from 'zod';
import { importerNames, rendererNames, sourceNames } from '../tools.js';

export type Mode = 'as-is' | 'compacted';
export type Schedule = 'hourly' | 'daily' | 'weekly';

export interface ExportStep {
  to: string;
  /** Absolute. */
  dir: string;
  mode: Mode;
  /** Epoch ms. A function, so that "7d" stays relative while a watch process runs. */
  since?: () => number;
}

export interface ImportStep {
  from: string;
  mode: Mode;
  since?: () => number;
}

export interface PipelineConfig {
  sources: { tool: string; export: ExportStep[]; import: ImportStep[] }[];
  sync?: {
    push?: { endpoint: string; encrypt?: boolean };
    schedule?: Schedule;
  };
}

/** Every problem at once, one per line: "<file>:<line>:<col>  sources[0].export[1].to: message" */
export class ConfigError extends Error {}

type Path = (string | number)[];

const DAY = 24 * 60 * 60 * 1000;

const expected = (what: string) => ({
  errorMap: (_: unknown, ctx: { data: unknown }) => ({
    message: `${ctx.data === undefined ? 'missing, ' : ''}expected ${what}`,
  }),
});

const mapping = <T extends z.ZodRawShape>(shape: T) => {
  const keys = Object.keys(shape).join(', ');
  return z
    .object(shape, {
      errorMap: (issue) => ({
        message:
          issue.code === 'unrecognized_keys' ? `unknown key, expected one of: ${keys}` : `expected a mapping with: ${keys}`,
      }),
    })
    .strict();
};

const unknownName = (name: string, names: string[]) =>
  `unknown name ${JSON.stringify(name)}, expected one of: ${names.join(', ')}`;

const oneOf = (names: string[]) =>
  z.string(expected(`one of: ${names.join(', ')}`)).refine(
    (name) => names.includes(name),
    (name) => ({ message: unknownName(name, names) }),
  );

function parseSince(text: string): (() => number) | undefined {
  const days = /^([1-9]\d*)d$/.exec(text);
  if (days) return () => Date.now() - Number(days[1]) * DAY;
  const date = /^(\d{4})-(\d\d)-(\d\d)$/.exec(text);
  if (!date) return undefined;
  const [year, month, day] = date.slice(1).map(Number);
  const midnight = new Date(year, month - 1, day);
  const real = midnight.getFullYear() === year && midnight.getMonth() === month - 1 && midnight.getDate() === day;
  return real ? () => midnight.getTime() : undefined;
}

/** These messages never contain the value: it may hold a password. */
function endpointProblems(endpoint: string): string[] {
  const problems: string[] = [];
  const known = /^(s3|gs|https?|file):\/\/./.test(endpoint);
  if (!known) problems.push('expected an address starting with s3://, gs://, https://, http:// or file://');
  if (!endpoint.startsWith('file:') && endpoint.includes('@')) {
    problems.push('remove the credentials from the address, they are read from the environment');
  }
  if (/[?#]/.test(endpoint)) {
    problems.push('remove the "?" or "#" part from the address, credentials are read from the environment');
  }
  if (known && !problems.length && (!URL.canParse(endpoint) || /^(?!file)\w+:\/\/\//.test(endpoint))) {
    problems.push('expected a valid address, such as s3://my-bucket/sessions');
  }
  return problems;
}

/** Built on each call because plugins add names after this module loads. */
function configSchema(base: string) {
  const sinceText = 'a real date (YYYY-MM-DD) or a number of days such as 7d';
  const step = {
    mode: z.enum(['as-is', 'compacted'], expected('as-is or compacted')).default('as-is'),
    since: z
      .string(expected(sinceText))
      .transform((text, ctx) => {
        const since = parseSince(text);
        if (since) return since;
        ctx.addIssue({ code: 'custom', message: `expected ${sinceText}` });
        return z.NEVER;
      })
      .optional(),
  };
  const dir = z
    .string(expected('a folder path (write "~" in quotes for the home folder)'))
    .regex(/\S/)
    .transform((path) =>
      resolve(
        base,
        path.replace(/^~(?=\/|$)/, () => homedir()),
      ),
    );
  const endpoint = z
    .string(expected('an address such as s3://my-bucket/sessions'))
    .superRefine((value, ctx) => endpointProblems(value).forEach((message) => ctx.addIssue({ code: 'custom', message })));

  return mapping({
    sources: z
      .array(
        mapping({
          tool: z.string(expected('a tool name')),
          export: z.array(mapping({ to: oneOf(rendererNames()), dir, ...step }), expected('a list of steps')).default([]),
          import: z.array(mapping({ from: oneOf(sourceNames()), ...step }), expected('a list of steps')).default([]),
        }),
        expected('a list of sources'),
      )
      .default([]),
    sync: mapping({
      push: mapping({
        endpoint,
        encrypt: z.boolean(expected('true or false')).optional(),
      }).optional(),
      schedule: z.enum(['hourly', 'daily', 'weekly'], expected('hourly, daily or weekly')).optional(),
    }).optional(),
  });
}

/** Rules across fields. They read the raw data because zod skips such rules as soon as one field is invalid. */
function crossFieldProblems(root: any): { path: Path; message: string }[] {
  const problems: { path: Path; message: string }[] = [];
  const none = (list: unknown) => list === undefined || (Array.isArray(list) && !list.length);

  if (none(root.sources) && root.sync?.push === undefined) {
    problems.push({
      path: [],
      message: 'nothing to do, expected at least one source with a step, or sync.push',
    });
  }
  for (const [i, source] of (Array.isArray(root.sources) ? root.sources : []).entries()) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    const { tool } = source;
    if (none(source.export) && none(source.import)) {
      problems.push({
        path: ['sources', i],
        message: 'expected at least one export or import step',
      });
    }
    if (typeof tool !== 'string') continue;
    const all = [...new Set([...sourceNames(), ...importerNames()])];
    const usable = all.filter(
      (name) =>
        (source.export === undefined || sourceNames().includes(name)) &&
        (source.import === undefined || importerNames().includes(name)),
    );
    if (!usable.includes(tool)) {
      const message = all.includes(tool)
        ? `${tool} does not support ${sourceNames().includes(tool) ? 'import' : 'export'}, expected one of: ${usable.join(', ')}`
        : unknownName(tool, usable);
      problems.push({ path: ['sources', i, 'tool'], message });
    }
    for (const [j, step] of (Array.isArray(source.import) ? source.import : []).entries()) {
      if (step?.from === tool) {
        problems.push({
          path: ['sources', i, 'import', j, 'from'],
          message: 'expected a tool other than the one imported into',
        });
      }
    }
  }
  return problems;
}

/** Offset of the node at `path` (of its key, with `atKey`), or of the nearest parent that exists. */
function offsetOf(doc: Document, path: Path, atKey: boolean): number {
  let node: any = doc.contents;
  let offset: number = node?.range?.[0] ?? 0;
  for (const [i, part] of path.entries()) {
    if (isAlias(node)) node = node.resolve(doc);
    let next: any;
    if (isSeq(node)) next = node.items[Number(part)];
    else if (isMap(node)) {
      // The last one, as in toJS(), when a key is there twice.
      const pair: any = node.items.filter(({ key }: any) => String(key?.value ?? key) === part).at(-1);
      next = atKey && i === path.length - 1 ? pair?.key : (pair?.value ?? pair?.key);
    }
    if (!next?.range) break;
    node = next;
    offset = node.range[0];
  }
  return offset;
}

const showPath = (path: Path): string =>
  path
    .map((part) => (typeof part === 'number' ? `[${part}]` : /^[\w-]+$/.test(part) ? `.${part}` : `[${JSON.stringify(part)}]`))
    .join('')
    .replace(/^\./, '');

/** YAML messages end in ": <text from the file>", which may be a password. */
const unquoted = (message: string): string => message.replace(/: [^]*$/, '');

export function parseConfig(text: string, path: string): PipelineConfig {
  const lineCounter = new LineCounter();
  const problems: { offset: number; message: string }[] = [];
  const fail = (): never => {
    const lines = problems
      .sort((a, b) => a.offset - b.offset)
      .map(({ offset, message }) => {
        const { line, col } = lineCounter.linePos(offset);
        return `${path}:${line || 1}:${col || 1}  ${message}`;
      });
    throw new ConfigError(lines.join('\n'));
  };

  let doc: Document;
  let root: unknown;
  try {
    // prettyErrors would quote the source in the message.
    doc = parseDocument(text, { lineCounter, prettyErrors: false });
    for (const { pos, message } of [...doc.errors, ...doc.warnings]) problems.push({ offset: pos[0], message: unquoted(message) });
    // Past a syntax error the structure is a guess, and so are its problems.
    if (doc.errors.some(({ code }) => code !== 'DUPLICATE_KEY')) return fail();
    root = doc.toJS();
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    problems.push({
      offset: 0,
      message: `cannot read this YAML: ${unquoted((err as Error).message)}`,
    });
    return fail();
  }

  if (!isMap(doc.contents)) {
    const found = root === null ? 'the file is empty, ' : '';
    problems.push({
      offset: offsetOf(doc, [], false),
      message: `${found}expected a mapping with: sources, sync`,
    });
    return fail();
  }

  const add = (at: Path, message: string, atKey = false) =>
    problems.push({
      offset: offsetOf(doc, at, atKey),
      message: at.length ? `${showPath(at)}: ${message}` : message,
    });

  const result = configSchema(dirname(path)).safeParse(root);
  for (const issue of result.error?.issues ?? []) {
    if (issue.code === 'unrecognized_keys') issue.keys.forEach((key) => add([...issue.path, key], issue.message, true));
    else add(issue.path, issue.message);
  }
  for (const problem of crossFieldProblems(root)) add(problem.path, problem.message);
  return problems.length || !result.success ? fail() : result.data;
}
