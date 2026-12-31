import { mkdirSync, writeFileSync, appendFileSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import type { SessionIR, MessageIR, PartIR, ToolCallPart, ToolResultPart } from '../ir/types.js';
import type { Importer, ImportResult } from './types.js';
import { codexSessionId, codexCallId, codexToolCallId, claudeUuid } from './ids.js';

interface ToolPair {
  call: ToolCallPart;
  result?: ToolResultPart;
}

/**
 * A tool's result does not always sit in the message that made the call — Claude Code
 * puts it in the following user turn — so results are gathered across the whole
 * session first and matched to their call by id.
 */
function collectToolResults(session: SessionIR): Map<string, ToolResultPart> {
  const results = new Map<string, ToolResultPart>();
  for (const msg of session.messages) {
    for (const part of msg.parts) {
      if (part.kind === 'tool_result') results.set(part.toolCallId, part);
    }
  }
  return results;
}

function pairTools(parts: PartIR[], toolResults: Map<string, ToolResultPart>): { nonTool: PartIR[]; pairs: ToolPair[] } {
  const nonTool: PartIR[] = [];
  const pairs: ToolPair[] = [];

  for (const p of parts) {
    if (p.kind === 'tool_call') {
      pairs.push({ call: p, result: toolResults.get(p.id) });
    } else if (p.kind === 'tool_result') {
      // Already emitted alongside its call. Pairing per message instead of per
      // session used to write it a second time as a call named 'unknown', which
      // doubled every tool call in a ported Claude session.
      continue;
    } else {
      nonTool.push(p);
    }
  }

  return { nonTool, pairs };
}

/**
 * The provider Codex itself would use. It refuses a thread whose provider is missing or
 * not in its config, so the source session's own ('anthropic', 'opencode-go') cannot be kept.
 */
function defaultProvider(codexRoot: string): string {
  try {
    const topLevel = readFileSync(join(codexRoot, 'config.toml'), 'utf-8').split(/^\s*\[/m)[0];
    return topLevel.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m)?.[1] ?? 'openai';
  } catch {
    return 'openai';
  }
}

export class CodexImporter implements Importer {
  readonly target = 'codex';
  private codexRoot: string;

  constructor(codexRoot?: string) {
    this.codexRoot = codexRoot ?? join(homedir(), '.codex');
  }

  importSession(session: SessionIR): ImportResult {
    const codexRoot = this.codexRoot;
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    const sessionsDir = join(codexRoot, 'sessions', String(y), m, d);

    if (!existsSync(sessionsDir)) {
      mkdirSync(sessionsDir, { recursive: true });
    }

    const sessionId = codexSessionId();
    // Codex finds rollouts by parsing this name, so it takes local time to the second and nothing more.
    const ts = `${y}-${m}-${d}T${now.toTimeString().slice(0, 8).replace(/:/g, '-')}`;
    const fileName = `rollout-${ts}-${sessionId}.jsonl`;
    const filePath = join(sessionsDir, fileName);
    const lines: string[] = [];

    lines.push(JSON.stringify({
      timestamp: now.toISOString(),
      type: 'session_meta',
      payload: {
        session_id: sessionId,
        id: sessionId,
        timestamp: now.toISOString(),
        cwd: session.cwd || process.cwd(),
        originator: 'sessionport',
        cli_version: '0.1.0',
        source: 'cli',
        thread_source: 'import',
        model_provider: defaultProvider(codexRoot),
      },
    }));

    const tsISO = now.toISOString();
    const toolResults = collectToolResults(session);

    const push = (type: string, payload: Record<string, unknown>) =>
      lines.push(JSON.stringify({ timestamp: tsISO, type, payload }));

    for (const msg of session.messages) {
      if (msg.role === 'system') continue;

      const { nonTool, pairs } = pairTools(msg.parts, toolResults);

      // Codex shows reasoning from the event; as a response item it would be sent to the
      // API, which only accepts reasoning it encrypted itself.
      for (const p of nonTool) {
        if (p.kind === 'reasoning' && p.text.trim()) push('event_msg', { type: 'agent_reasoning', text: p.text });
      }

      // A turn that only carries tool results has no text; a message for it would be blank.
      const texts = nonTool.flatMap((p) => (p.kind === 'text' && p.text.trim() ? [p.text] : []));
      if (texts.length > 0) {
        const assistant = msg.role === 'assistant';
        push('response_item', {
          type: 'message',
          id: `msg_${claudeUuid()}`,
          role: msg.role,
          content: texts.map((text) => ({ type: assistant ? 'output_text' : 'input_text', text })),
        });
        // The response item is what the model reads. The event is what the transcript,
        // and the resume list's preview, are built from.
        if (assistant) push('event_msg', { type: 'agent_message', message: texts.join('\n\n') });
        else if (msg.role === 'user') push('event_msg', { type: 'user_message', message: texts.join('\n\n') });
      }

      for (const pair of pairs) {
        // One id per pair: a fresh codexCallId() for the output meant no result
        // ever pointed back at the call it came from.
        const callId = codexCallId();

        push('response_item', {
          type: 'custom_tool_call',
          id: codexToolCallId(),
          status: 'completed',
          call_id: callId,
          // The API rejects the whole session over one name outside this shape.
          name: (pair.call.name || 'exec').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64),
          input: typeof pair.call.input === 'string' ? pair.call.input : JSON.stringify(pair.call.input ?? {}),
        });

        // Every call needs an answer, including one the source tool never finished.
        push('response_item', {
          type: 'custom_tool_call_output',
          id: `ctco_${claudeUuid()}`,
          call_id: callId,
          output: [{ type: 'input_text', text: pair.result?.content ?? 'No tool output captured (imported session).' }],
        });
      }
    }

    writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8');

    const indexPath = join(codexRoot, 'session_index.jsonl');
    const indexEntry = JSON.stringify({
      id: sessionId,
      thread_name: session.title,
      updated_at: now.toISOString(),
    });

    try {
      appendFileSync(indexPath, indexEntry + '\n', 'utf-8');
    } catch {
      writeFileSync(indexPath, indexEntry + '\n', 'utf-8');
    }

    return {
      target: 'codex',
      sessionId,
      path: filePath,
      cwd: session.cwd || process.cwd(),
      messageCount: session.messages.length,
    };
  }
}
