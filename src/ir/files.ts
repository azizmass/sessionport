import type { SessionIR, ToolCallPart } from './types.js';

const WRITERS = new Set(['write', 'edit', 'multiedit', 'notebookedit', 'apply_patch', 'patch', 'edit_file_v2']);
const READERS = new Set(['read', 'notebookread', 'read_file_v2']);
const PATCH_FILE = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

export interface TouchedFiles {
  read: string[];
  modified: string[];
}

/** The path in a call shortened by compactSession: `edit <path>`, the bare path, or JSON cut short. */
function compactedPath(input: unknown, name: string): string | undefined {
  if (!WRITERS.has(name) && !READERS.has(name)) return undefined;
  // Claude and OpenCode only accept keyed inputs, so an import wraps the text as { input }.
  const text = input && typeof input === 'object' ? (input as Record<string, unknown>).input : input;
  if (typeof text !== 'string' || text.includes('*** Begin Patch')) return undefined;
  const json = /"(?:file_path|filePath|notebook_path)":("(?:[^"\\\u0000-\u001f]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*")/.exec(text);
  if (json) return JSON.parse(json[1]) as string;
  if (WRITERS.has(name)) return /^edit (.+)$/.exec(text)?.[1];
  return /^[^\n{]+$/.test(text) ? text : undefined;
}

/** A tool call's arguments. Codex records some of them as a JSON string. */
export function callInput(call: ToolCallPart): Record<string, unknown> {
  let input = call.input;
  if (typeof input === 'string' && input.trimStart().startsWith('{')) {
    try {
      input = JSON.parse(input);
    } catch {
      // A script that merely starts with a brace.
    }
  }
  return (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
}

/** The apply_patch body in a tool call, or ''. Codex passes it as a bare string, or escaped inside an exec script. */
export function patchText(call: ToolCallPart): string {
  const values = Object.values(callInput(call));
  return (values.length ? values : [call.input])
    .filter((v): v is string => typeof v === 'string' && v.includes('*** Begin Patch'))
    .map((v) =>
      /\*\*\* Begin Patch\r?\n/.test(v) ? v : v.replace(/\\([n"\\])/g, (_, c: string) => (c === 'n' ? '\n' : c)),
    )
    .join('\n');
}

/** Files one tool call names: by argument, or inside an apply_patch body. */
export function callFiles(call: ToolCallPart): TouchedFiles {
  const name = call.name.toLowerCase();
  const input = callInput(call);
  // compactSession cuts a patch short and ends it with `...`; a path cut that way is not a real one.
  const patched = [...patchText(call).matchAll(PATCH_FILE)].map((m) => m[1].trim()).filter((f) => !f.endsWith('...'));
  const modified = new Set(patched);

  // relativeWorkspacePath (absolute despite its name) and targetFile are Cursor's.
  const path =
    input.file_path ??
    input.filePath ??
    input.notebook_path ??
    input.relativeWorkspacePath ??
    input.targetFile ??
    input.path ??
    compactedPath(call.input, name);
  if (typeof path === 'string' && WRITERS.has(name)) modified.add(path);
  const read = typeof path === 'string' && READERS.has(name) ? [path] : [];
  return { read, modified: [...modified] };
}

/** Files a session's tool calls name. Shell commands are not parsed, so edits made by `sed` are missed. */
export function touchedFiles(session: SessionIR): TouchedFiles {
  const read = new Set<string>();
  const modified = new Set<string>();
  for (const message of session.messages) {
    for (const part of message.parts) {
      if (part.kind !== 'tool_call') continue;
      const files = callFiles(part);
      files.read.forEach((f) => read.add(f));
      files.modified.forEach((f) => modified.add(f));
    }
  }
  return { read: [...read], modified: [...modified] };
}
