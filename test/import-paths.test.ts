import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { ClaudeImporter } from '../src/importers/claude.js';
import { CodexImporter } from '../src/importers/codex.js';
import { OpenCodeImporter } from '../src/importers/opencode.js';
import { toolInput } from '../src/importers/tools.js';
import { ClaudeReader } from '../src/readers/claude.js';
import { CodexReader } from '../src/readers/codex.js';
import { OpenCodeReader } from '../src/readers/opencode.js';
import type { SessionIR, SourceTool } from '../src/ir/types.js';
import { createOpenCodeV2Fixture } from './fixtures/gen-fixtures.js';

const FIXTURES = join(process.cwd(), 'test/fixtures');

describe('all import paths', () => {
  let dir: string;
  let db: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'sessionport-paths-'));
    db = join(dir, 'opencode.db');
    createOpenCodeV2Fixture(db);
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const read: Record<SourceTool, () => SessionIR> = {
    claude: () => new ClaudeReader().readFromFile(join(FIXTURES, 'claude-test.jsonl')),
    codex: () => new CodexReader().readFromFile(join(FIXTURES, 'codex-test.jsonl')),
    opencode: () => new OpenCodeReader(db).readSession('ses_v2fixture'),
  };

  // Imports into the target and reads the result back with the target's own reader.
  const port: Record<SourceTool, (s: SessionIR) => SessionIR> = {
    claude: (s) => new ClaudeReader().readFromFile(new ClaudeImporter(join(dir, 'claude')).importSession(s).path),
    codex: (s) => new CodexReader(join(dir, 'codex')).readSession(new CodexImporter(join(dir, 'codex')).importSession(s).sessionId),
    opencode: (s) => new OpenCodeReader(db).readSession(new OpenCodeImporter(db).importSession(s).sessionId),
  };

  /** What a port must not lose, whichever message each tool files it under. */
  function content(session: SessionIR) {
    const parts = session.messages.flatMap((m) => m.parts.map((part) => ({ role: m.role, part })));
    const results = new Map(parts.flatMap(({ part }) => (part.kind === 'tool_result' ? [[part.toolCallId, part.content]] : [])));
    return {
      texts: parts.flatMap(({ role, part }) => (part.kind === 'text' && part.text.trim() ? [[role, part.text]] : [])),
      tools: parts.flatMap(({ part }) =>
        part.kind === 'tool_call'
          ? [{ name: part.name.toLowerCase(), input: toolInput(part.input), output: results.get(part.id) }]
          : [],
      ),
    };
  }

  it.each<[SourceTool, SourceTool]>([
    ['claude', 'opencode'],
    ['claude', 'codex'],
    ['opencode', 'claude'],
    ['opencode', 'codex'],
    ['codex', 'claude'],
    ['codex', 'opencode'],
  ])('%s -> %s keeps the conversation and pairs every tool call with its result', (source, target) => {
    const session = read[source]();
    const before = content(session);
    expect(before.texts.length).toBeGreaterThan(1);
    expect(before.tools).toHaveLength(1);
    expect(before.tools[0].output).toContain('def auth(): pass');

    const ported = port[target](session);
    expect(ported.sourceTool).toBe(target);
    expect(content(ported)).toEqual(before);
  });

  it('keeps reasoning on the assistant turn it came from through Codex', () => {
    const base = read.claude();
    const reasoning = (text: string) => ({ kind: 'reasoning' as const, text });
    const ported = port.codex({
      ...base,
      messages: [
        { id: '1', role: 'user', timestamp: 1, parts: [{ kind: 'text', text: 'Do A.' }] },
        { id: '2', role: 'assistant', timestamp: 2, parts: [reasoning('Think A.'), { kind: 'tool_call', id: 'a', name: 'Bash', input: {} }] },
        { id: '3', role: 'user', timestamp: 3, parts: [{ kind: 'text', text: 'Stop, do B.' }] },
        { id: '4', role: 'assistant', timestamp: 4, parts: [reasoning('Think B.')] },
      ],
    });
    const kinds = ported.messages.map((m) => [m.role, ...m.parts.map((p) => (p.kind === 'reasoning' ? p.text : p.kind))]);
    expect(kinds).toEqual([
      ['user', 'text'],
      ['assistant', 'Think A.', 'tool_call'],
      ['user', 'tool_result'],
      ['user', 'text'],
      ['assistant', 'Think B.'],
    ]);
  });

  it('reads the function_call items Codex writes for its built-in tools', () => {
    const file = join(FIXTURES, 'codex-function-call.jsonl');
    expect(readFileSync(file, 'utf-8')).toContain('"function_call"');
    expect(content(new CodexReader().readFromFile(file)).tools).toEqual([
      { name: 'wait', input: { seconds: 5 }, output: 'done' },
    ]);
  });
});
