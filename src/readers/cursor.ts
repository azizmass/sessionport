import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import type { MessageIR, ModelInfo, PartIR, SessionIR } from '../ir/types.js';
import type { Reader, SessionSummary } from './types.js';
import { cursorUserDir } from '../paths.js';
import { cleanTitle, displayTitle, UNTITLED } from '../ir/normalize.js';

interface CursorTool {
  name?: string;
  toolCallId?: string;
  status?: string;
  params?: string;
  rawArgs?: string;
  result?: string;
  error?: string;
}

interface CursorBubble {
  bubbleId?: string;
  /** 1 is the user, 2 the assistant. */
  type?: number;
  text?: string;
  createdAt?: string;
  timingInfo?: { clientStartTime?: number };
  modelInfo?: { modelName?: string };
  tokenCount?: { inputTokens?: number; outputTokens?: number };
  thinking?: { text?: string };
  toolFormerData?: CursorTool;
}

interface CursorComposer {
  name?: string;
  createdAt?: number;
  lastUpdatedAt?: number;
  modelConfig?: { modelName?: string };
  fullConversationHeadersOnly?: { bubbleId: string; type?: number }[];
  /** Older versions kept the bubbles here instead of in rows of their own. */
  conversation?: CursorBubble[];
}

const COMPOSER = 'composerData:';

function parse<T>(json: unknown): T | undefined {
  try {
    return (JSON.parse(String(json)) as T) ?? undefined;
  } catch {
    return undefined;
  }
}

function toModel(name: string | undefined): ModelInfo | undefined {
  return name && name !== 'default' ? { provider: 'cursor', id: name } : undefined;
}

/** A composer's bubbles in order, loaded one at a time; unreadable ones are skipped. */
function* bubblesOf(db: Database.Database, id: string, composer: CursorComposer): Generator<CursorBubble> {
  const headers = composer.fullConversationHeadersOnly;
  if (!headers?.length) {
    yield* (composer.conversation ?? []).filter(Boolean);
    return;
  }
  const byKey = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').pluck();
  for (const header of headers) {
    const bubble = parse<CursorBubble>(byKey.get(`bubbleId:${id}:${header?.bubbleId}`));
    if (bubble) yield { ...bubble, bubbleId: header.bubbleId };
  }
}

function titleOf(composer: CursorComposer, bubbles: Iterable<CursorBubble>): string {
  if (composer.name) return composer.name;
  for (const bubble of bubbles) {
    if (bubble.type !== 1 || !bubble.text) continue;
    const title = cleanTitle(bubble.text);
    if (title !== UNTITLED) return title;
  }
  return UNTITLED;
}

function toolResult(tool: CursorTool): { content: string; isError: boolean } | undefined {
  if (tool.status === 'loading') return undefined;
  if (tool.status === 'error') {
    const message = parse<{ clientVisibleErrorMessage?: string }>(tool.error)?.clientVisibleErrorMessage;
    return { content: message || tool.result || 'Tool call failed.', isError: true };
  }
  const result = parse<{ output?: unknown; exitCode?: number }>(tool.result);
  if (typeof result?.output === 'string') return { content: result.output, isError: !!result.exitCode };
  return { content: tool.result || '[output not stored by Cursor]', isError: false };
}

function toParts(bubble: CursorBubble): PartIR[] {
  const parts: PartIR[] = [];
  if (bubble.thinking?.text) parts.push({ kind: 'reasoning', text: bubble.thinking.text });
  if (bubble.text) parts.push({ kind: 'text', text: bubble.text });

  const tool = bubble.toolFormerData;
  if (tool?.name) {
    // Cursor can join two ids with a newline: "call_x\nfc_y".
    const id = tool.toolCallId?.split('\n')[0] || `call_${bubble.bubbleId}`;
    parts.push({
      kind: 'tool_call',
      id,
      name: tool.name,
      input: parse(tool.params) ?? parse(tool.rawArgs) ?? (tool.rawArgs || tool.params || {}),
    });
    const result = toolResult(tool);
    if (result) parts.push({ kind: 'tool_result', toolCallId: id, ...result });
  }
  return parts;
}

function toMessages(bubbles: CursorBubble[], id: string, createdAt: number): MessageIR[] {
  const messages: MessageIR[] = [];
  let model: ModelInfo | undefined;
  for (const [index, bubble] of bubbles.entries()) {
    const isUser = bubble.type === 1;
    // Only the user's bubble names the model that answers it.
    if (isUser && bubble.modelInfo) model = toModel(bubble.modelInfo.modelName);
    const parts = toParts(bubble);
    if (!parts.length) continue;
    const { inputTokens: input, outputTokens: output } = bubble.tokenCount ?? {};
    messages.push({
      id: bubble.bubbleId ?? `${id}_${index}`,
      role: isUser ? 'user' : 'assistant',
      timestamp: Date.parse(bubble.createdAt ?? '') || bubble.timingInfo?.clientStartTime || createdAt,
      model: isUser ? undefined : model,
      tokens: input || output ? { input, output } : undefined,
      parts,
    });
  }
  return messages;
}

export class CursorReader implements Reader {
  readonly tool = 'cursor';

  constructor(private userDir = cursorUserDir()) {}

  private open(): Database.Database {
    return new Database(join(this.userDir, 'globalStorage', 'state.vscdb'), { readonly: true });
  }

  listSessions(): SessionSummary[] {
    let db: Database.Database;
    try {
      db = this.open();
    } catch {
      return [];
    }

    try {
      const summaries: SessionSummary[] = [];
      // A key range uses the index; LIKE would scan a database that can reach gigabytes.
      const rows = db
        .prepare("SELECT key, value FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'")
        .iterate() as Iterable<{ key: string; value: unknown }>;
      for (const { key, value } of rows) {
        const composer = parse<CursorComposer>(value);
        // Every chat tab the user opened leaves a composer, used or not.
        if (!composer?.fullConversationHeadersOnly?.length && !composer?.conversation?.length) continue;
        const id = key.slice(COMPOSER.length);
        const createdAt = composer.createdAt ?? 0;
        summaries.push({
          id,
          title: titleOf(composer, bubblesOf(db, id, composer)),
          tool: this.tool,
          createdAt,
          updatedAt: composer.lastUpdatedAt ?? createdAt,
          model: toModel(composer.modelConfig?.modelName)?.id,
          path: '',
        });
      }
      return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      return [];
    } finally {
      db.close();
    }
  }

  readSession(id: string): SessionIR {
    let db: Database.Database;
    try {
      db = this.open();
    } catch (err) {
      throw new Error(`Cannot open Cursor database: ${(err as Error).message}`);
    }

    try {
      const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').pluck().get(COMPOSER + id);
      if (row === undefined || row === null) throw new Error(`Cursor session not found: ${id}`);
      const composer = parse<CursorComposer>(row);
      if (!composer) throw new Error(`Cursor session is damaged: ${id}`);

      const createdAt = composer.createdAt ?? 0;
      const updatedAt = composer.lastUpdatedAt ?? createdAt;
      const bubbles = [...bubblesOf(db, id, composer)];
      const messages = toMessages(bubbles, id, createdAt);
      return {
        id,
        sourceTool: 'cursor',
        title: displayTitle({ title: titleOf(composer, bubbles), updatedAt, createdAt }),
        cwd: this.workspaceOf(id),
        model: toModel(composer.modelConfig?.modelName) ?? messages.find((m) => m.model)?.model,
        createdAt,
        updatedAt,
        messages,
      };
    } finally {
      db.close();
    }
  }

  private folders?: Map<string, string>;

  /** The global database does not say where a chat ran; each workspace lists its own chats. */
  private workspaceOf(id: string): string | undefined {
    this.folders ??= this.readFolders();
    return this.folders.get(id);
  }

  private readFolders(): Map<string, string> {
    const folders = new Map<string, string>();
    const root = join(this.userDir, 'workspaceStorage');
    let workspaces: string[];
    try {
      workspaces = readdirSync(root);
    } catch {
      return folders;
    }
    for (const name of workspaces) {
      let db: Database.Database | undefined;
      try {
        const { folder } = JSON.parse(readFileSync(join(root, name, 'workspace.json'), 'utf8')) as { folder?: string };
        if (!folder?.startsWith('file:')) continue;
        db = new Database(join(root, name, 'state.vscdb'), { readonly: true });
        const value = db.prepare("SELECT value FROM ItemTable WHERE key = 'composer.composerData'").pluck().get();
        const chats = parse<{ allComposers?: { composerId?: string }[] }>(value)?.allComposers ?? [];
        for (const chat of chats) if (chat?.composerId) folders.set(chat.composerId, fileURLToPath(folder));
      } catch {
        // a missing or damaged workspace only costs its chats their folder
      } finally {
        db?.close();
      }
    }
    return folders;
  }
}
