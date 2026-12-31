import type { SessionIR, ToolCallPart } from './types.js';

const WRITERS = new Set(['write', 'edit', 'multiedit', 'notebookedit', 'apply_patch', 'patch']);
const READERS = new Set(['read', 'notebookread']);
const PATCH_FILE = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

export interface TouchedFiles {
  read: string[];
  modified: string[];
}

/** Files one tool call names: by argument, or inside an apply_patch body. */
export function callFiles(call: ToolCallPart): TouchedFiles {
  const name = call.name.toLowerCase();
  const input = (call.input && typeof call.input === 'object' ? call.input : {}) as Record<string, unknown>;

  // Codex passes a patch as a bare string, or inside an exec script as an escaped one.
  const text = [call.input, ...Object.values(input)]
    .filter((v): v is string => typeof v === 'string' && v.includes('*** Begin Patch'))
    .join('\n')
    .replace(/\\n/g, '\n');
  const modified = new Set([...text.matchAll(PATCH_FILE)].map((m) => m[1].trim()));

  const path = input.file_path ?? input.filePath ?? input.notebook_path;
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
