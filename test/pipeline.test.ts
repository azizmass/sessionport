import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { parseConfig } from '../src/pipeline/config.js';
import { runPipeline, type RunOptions } from '../src/pipeline/run.js';

const FIXTURES = resolve(import.meta.dirname, 'fixtures/claude-projects');
const realHome = process.env.HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sp-run-'));
  process.env.HOME = home;
  cpSync(FIXTURES, join(home, '.claude', 'projects'), { recursive: true });
});
afterEach(() => {
  process.env.HOME = realHome;
  rmSync(home, { recursive: true, force: true });
});

const run = (yaml: string, options?: RunOptions) => runPipeline(parseConfig(yaml, join(home, 'sessionport.yaml')), options);
const filesIn = (dir: string, match: RegExp) =>
  existsSync(join(home, dir)) ? (readdirSync(join(home, dir), { recursive: true }) as string[]).filter((f) => match.test(f)) : [];
const claudeFiles = () => filesIn('.claude/projects', /\.jsonl$/);
const codexFiles = () => filesIn('.codex', /rollout-/);
const say = (text: string) =>
  appendFileSync(
    join(home, '.claude/projects/test-project/claude-test.jsonl'),
    JSON.stringify({ type: 'user', uuid: text, timestamp: '2026-09-01T00:00:00Z', message: { role: 'user', content: text } }) + '\n',
  );

const TO_CODEX = `
sources:
  - tool: codex
    import:
      - from: claude
`;
const BOTH_WAYS = `${TO_CODEX}
  - tool: claude
    import:
      - from: codex
`;
const EXPORT = `
sources:
  - tool: claude
    export:
      - to: markdown
        dir: ./docs
`;

describe('imports', () => {
  it('imports a session once, however often it runs', async () => {
    const [first] = await run(TO_CODEX);
    expect(first.failures).toEqual([]);
    const files = codexFiles();
    expect(files.length).toBe(first.counts.imported);
    expect(files.length).toBeGreaterThan(2);

    const [second] = await run(TO_CODEX);
    expect(second.counts.imported).toBeUndefined();
    expect(second.counts.unchanged).toBe(files.length);
    expect(codexFiles()).toEqual(files);
  });

  it('leaves the copy alone and says so when the source goes on', async () => {
    await run(TO_CODEX);
    const files = codexFiles();
    say('one more thing');
    for (let i = 0; i < 2; i++) {
      const [result] = await run(TO_CODEX);
      expect(result.counts['changed, left alone']).toBe(1);
      expect(result.notes).toHaveLength(1);
      expect(result.notes[0]).toContain('sessionport import claude claude-test codex --mode as-is');
    }
    expect(codexFiles()).toEqual(files);
  });

  it('does not send its own copies back, even once they went on', async () => {
    const claude = claudeFiles().length;
    await run(BOTH_WAYS);
    const codex = codexFiles();
    appendFileSync(
      join(home, '.codex', codex[0]),
      JSON.stringify({ timestamp: '2026-09-01T00:00:00Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go on' }] } }) + '\n',
    );
    const results = await run(BOTH_WAYS);
    expect(results[1].counts).toEqual({ 'imported by sessionport, skipped': codex.length });
    expect(claudeFiles()).toHaveLength(claude);
    expect(codexFiles()).toEqual(codex);
  });

  it('counts without writing in a dry run', async () => {
    const [dry] = await run(TO_CODEX, { dryRun: true });
    expect(codexFiles()).toEqual([]);
    expect(existsSync(join(home, '.config'))).toBe(false);
    const [real] = await run(TO_CODEX);
    expect(dry.counts['to import']).toBe(real.counts.imported);
  });

  it('goes on after a step that fails', async () => {
    const results = await run(`
sources:
  - tool: opencode
    import:
      - from: claude
  - tool: claude
    export:
      - to: json
        dir: data
`);
    expect(results[0].failures[0]).toContain('OpenCode database not found');
    expect(results[1].failures).toEqual([]);
    expect(results[1].counts.written).toBeGreaterThan(0);
  });
});

describe('exports', () => {
  it('rewrites a file only when its session changed or the file is gone', async () => {
    const [first] = await run(EXPORT);
    const docs = join(home, 'docs');
    const files = readdirSync(docs);
    expect(files).toHaveLength(first.counts.written);
    const old = new Date('2020-01-01');
    for (const f of files) utimesSync(join(docs, f), old, old);

    say('a new question');
    const gone = files.find((f) => f.includes('titled'))!;
    rmSync(join(docs, gone));
    const [second] = await run(EXPORT);
    expect(second.counts).toEqual({ written: 2, unchanged: files.length - 2 });
    const rewritten = readdirSync(docs).filter((f) => statSync(join(docs, f)).mtimeMs !== old.getTime());
    expect(rewritten.sort()).toEqual(['claude_claude-test_as-is.md', gone].sort());
    expect(readFileSync(join(docs, 'claude_claude-test_as-is.md'), 'utf-8')).toContain('a new question');
  });

  it('leaves an empty session alone, though its made-up title has the current time in it', async () => {
    writeFileSync(join(home, '.claude/projects/test-project/nothing.jsonl'), '{"type":"mode","mode":"normal"}\n');
    const [{ counts }] = await run(EXPORT);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3_600_000 });
    try {
      expect((await run(EXPORT))[0].counts).toEqual({ unchanged: counts.written });
    } finally {
      vi.useRealTimers();
    }
  });

  it('honours since', async () => {
    const dir = join(home, '.claude/projects/test-project');
    const old = new Date('2020-01-01');
    for (const f of readdirSync(dir)) if (f !== 'claude-test.jsonl') utimesSync(join(dir, f), old, old);
    const [result] = await run(EXPORT + '        since: 7d\n');
    expect(result.counts).toEqual({ written: 1 });
  });
});

it('pushes to the endpoint, and only compares in a dry run', async () => {
  const yaml = `sync:\n  push:\n    endpoint: file://${home}/remote\n`;
  // Claude names its transcripts by UUID, and only those are synced.
  const projects = join(home, '.claude/projects/test-project');
  cpSync(join(projects, 'claude-test.jsonl'), join(projects, '11111111-2222-4333-8444-555555555555.jsonl'));
  expect((await run(yaml))[0].failures).toHaveLength(1);
  mkdirSync(join(home, 'remote'));
  const [dry] = await run(yaml, { dryRun: true });
  expect(dry.failures).toEqual([]);
  expect(readdirSync(join(home, 'remote'))).toEqual([]);
  const [first] = await run(yaml);
  expect(first.failures).toEqual([]);
  expect(first.counts.uploaded).toBe(dry.counts['to upload']);
  expect(first.counts.uploaded).toBeGreaterThan(0);
  const [second] = await run(yaml);
  expect(second.counts).toMatchObject({ uploaded: 0, unchanged: first.counts.uploaded });
});
