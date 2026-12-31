import { createHash } from 'crypto';
import { promisify } from 'util';
import { gunzip, gzip } from 'zlib';
import { z } from 'zod';

export const SYNC_TOOLS = ['claude', 'opencode', 'codex'] as const;
export type SyncTool = (typeof SYNC_TOOLS)[number];

export interface BundleFile {
  /** Relative to the tool's own directory, always with forward slashes. */
  path: string;
  mtime: number;
  data: Buffer;
}

/** One session exactly as its tool stores it. */
export interface Bundle {
  tool: SyncTool;
  id: string;
  updatedAt: number;
  files: BundleFile[];
}

const IDS: Record<SyncTool, RegExp> = {
  // Strict, because other folders sit next to the sessions: `memory` holds files Claude obeys.
  claude: /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|agent-[A-Za-z0-9_-]{1,120})$/i,
  opencode: /^ses_[A-Za-z0-9_-]{1,120}$/,
  codex: /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/,
};

export function validId(tool: SyncTool, id: string): boolean {
  return IDS[tool].test(id);
}

const CODEX_ROLLOUT =
  /^(?:sessions\/\d{4}\/\d{2}\/\d{2}|archived_sessions)\/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3}Z)?-([A-Za-z0-9_-]+)\.jsonl$/;
export const CODEX_INDEX = 'session_index.jsonl';
export const OPENCODE_ROWS = 'rows.jsonl';

export function codexRolloutId(path: string): string | undefined {
  return CODEX_ROLLOUT.exec(path)?.[1];
}

/** Bundles come from a remote that is not trusted: each may only touch its own session's files. */
function pathAllowed(tool: SyncTool, id: string, path: string): boolean {
  if (tool === 'opencode') return path === OPENCODE_ROWS;
  if (tool === 'codex') return path === CODEX_INDEX || codexRolloutId(path) === id;
  const segments = path.split('/');
  const bad = process.platform === 'win32' ? /[\u0000-\u001f\\:]/ : /[\u0000-\u001f\\]/;
  if (segments.some((s) => s === '' || s === '.' || s === '..' || bad.test(s))) return false;
  if (!/^~?[A-Za-z0-9._-]*$/.test(segments[0])) return false;
  return segments.length === 2 ? segments[1] === `${id}.jsonl` : segments.length > 2 && segments[1] === id;
}

export function checkBundle(bundle: Bundle): Bundle {
  const { tool, id, files } = bundle;
  if (!validId(tool, id)) throw new Error('unexpected session id');
  if (files.some((f) => !pathAllowed(tool, id, f.path))) throw new Error('unexpected file path in the session');
  // Claude's transcript is the only file directly in a project folder.
  const isMain = (path: string) => (tool === 'claude' ? path.split('/').length === 2 : path !== CODEX_INDEX);
  if (!files.some((f) => isMain(f.path))) throw new Error('the session has no transcript');
  if (new Set(files.map((f) => f.path)).size !== files.length) throw new Error('duplicate file path in the session');
  return bundle;
}

/** Times are left out: touching a file does not make it a new version. */
export function hashBundle(bundle: Bundle): string {
  const hash = createHash('sha256');
  for (const file of [...bundle.files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    hash.update(`${file.path}\0${file.data.length}\0`).update(file.data);
  }
  return hash.digest('hex');
}

const headerSchema = z.object({
  v: z.literal(1),
  tool: z.enum(SYNC_TOOLS),
  id: z.string(),
  updatedAt: z.number(),
  files: z.array(z.object({ path: z.string(), mtime: z.number().nonnegative(), size: z.number().int().nonnegative() })),
});

const MAX_BUNDLE = 2 ** 31;

/** gzip of a one-line JSON header followed by the files' bytes. */
export async function encodeBundle(bundle: Bundle): Promise<Buffer> {
  const { tool, id, updatedAt, files } = bundle;
  if (files.reduce((sum, f) => sum + f.data.length, 0) > MAX_BUNDLE - 2 ** 24) throw new Error('the session is larger than 2 GB');
  const header = { v: 1, tool, id, updatedAt, files: files.map((f) => ({ path: f.path, mtime: f.mtime, size: f.data.length })) };
  return promisify(gzip)(Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), ...files.map((f) => f.data)]));
}

export async function decodeBundle(data: Buffer): Promise<Bundle> {
  let raw: Buffer;
  let header: z.infer<typeof headerSchema>;
  let offset: number;
  try {
    raw = (await promisify(gunzip)(data, { maxOutputLength: MAX_BUNDLE })) as Buffer;
    offset = raw.indexOf(10) + 1;
    header = headerSchema.parse(JSON.parse(raw.toString('utf-8', 0, offset)));
  } catch {
    throw new Error('the stored session is damaged');
  }
  const files = header.files.map((f) => {
    const file = { path: f.path, mtime: f.mtime, data: raw.subarray(offset, offset + f.size) };
    offset += f.size;
    return file;
  });
  if (offset !== raw.length) throw new Error('the stored session is damaged');
  return checkBundle({ tool: header.tool, id: header.id, updatedAt: header.updatedAt, files });
}
