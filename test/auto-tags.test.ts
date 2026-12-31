import { autoTags } from '../src/tags/auto.js';
import type { MessageIR, PartIR, SessionIR } from '../src/ir/types.js';

const call = (name: string, input: unknown): PartIR => ({ kind: 'tool_call', id: 'c', name, input });
const bash = (command: string) => call('Bash', { command });
const write = (file_path: string, content = '') => call('Write', { file_path, content });
const read = (file_path: string) => call('Read', { file_path });
const user = (text: string): MessageIR => ({ id: 'u', role: 'user', timestamp: 0, parts: [{ kind: 'text', text }] });

function session(messages: MessageIR[], title = 'Untitled'): SessionIR {
  return { id: 's', sourceTool: 'claude', title, createdAt: 0, updatedAt: 0, messages };
}
const did = (...parts: PartIR[]) => autoTags(session([{ id: 'a', role: 'assistant', timestamp: 0, parts }]));
const asked = (...texts: string[]) => autoTags(session(texts.map(user)));

describe('language tags', () => {
  it('come from changed files, or from several read ones', () => {
    expect(did(write('/p/a.ts'))).toEqual(['typescript']);
    expect(did(read('/p/a.py'), read('/p/b.py'))).toEqual([]);
    expect(did(read('/p/a.py'), read('/p/b.py'), read('/p/c.py'))).toEqual(['python']);
  });

  it('ignore vendored files, config files, data formats and a stray script', () => {
    expect(did(write('/p/node_modules/x/a.js'), write('/p/vite.config.js'), write('/p/a.json'))).toEqual([]);
    const many = Array.from({ length: 20 }, (_, i) => write(`/p/${i}.ts`));
    expect(did(...many, write('/p/run.sh'))).toEqual(['typescript']);
  });
});

describe('tool tags', () => {
  it('need two calls that run the program', () => {
    expect(did(bash('npx vitest run'))).toEqual([]);
    expect(did(bash('cd web && CI=1 timeout 60 npx vitest run'), bash('pnpm exec vitest'))).toEqual(['vitest']);
    expect(did(bash('uv run pytest -q'), bash('python3 -m pytest'))).toEqual(['pytest']);
    expect(did(bash('docker ps'), bash('docker --version'))).toEqual([]);
  });

  it('ignore names that are only text', () => {
    const texts = ['grep -r "docker run; docker ps" .', 'cat > a.md <<EOF\ndocker run x\nEOF', '# docker run', "echo 'x\ndocker run'"];
    expect(did(...texts.map(bash))).toEqual([]);
    expect(did(bash('cat <<EOF\nx\nEOF\ndocker run x'), bash('docker build .'))).toEqual(['docker']);
  });

  it('accept one install command or manifest dependency', () => {
    expect(did(bash('npm i -D react@18 left-pad'))).toEqual(['react']);
    expect(did(bash('uv pip install "fastapi[all]>=0.1"'))).toEqual(['fastapi']);
    expect(did(bash('pnpm --filter web add @nestjs/core'))).toEqual(['nestjs']);
    expect(did(write('/p/package.json', '{"name":"vue","dependencies":{"next":"^15.0.0"}}'))).toEqual(['nextjs']);
    expect(did(write('/p/requirements.txt', 'Django>=5\nfoo==1'))).toEqual(['django']);
  });

  it('read imports from written code only', () => {
    const code = `import { useState } from 'react';\nimport x from './vue';`;
    expect(did(write('/p/a.tsx', code), call('edit', { filePath: '/p/b.tsx', newString: code }))).toEqual(['typescript', 'react']);
    expect(did(write('/p/a.tsx', code))).toEqual(['typescript']);
    expect(did(write('/p/a.md', code), write('/p/b.md', code))).toEqual([]);
    expect(did(write('/p/a.py', 'from flask import Flask'), write('/p/b.py', 'import flask'))).toEqual(['python', 'flask']);
  });

  it('know files that belong to one tool', () => {
    expect(did(write('/p/.github/workflows/ci.yml'))).toEqual(['github-actions']);
    expect(did(read('/p/.github/workflows/ci.yml'))).toEqual([]);
  });

  it('read Codex shapes: argv, JSON strings, exec scripts and patches', () => {
    expect(did(call('shell', { command: ['bash', '-lc', 'psql -c x'] }), call('Bash', '{"command":"psql x"}'))).toEqual(['postgres']);
    const exec = call('exec', 'await tools.exec_command({"cmd":"cd \\"a\\" && kubectl get pods"})');
    expect(did(exec, exec)).toEqual(['kubernetes']);
    const patch = `*** Begin Patch\n*** Update File: package.json\n@@\n-    "vue": "^3.0.0"\n     "jest": "^29.0.0"\n+    "react": "^18.0.0"\n*** End Patch`;
    expect(did(call('apply_patch', patch))).toEqual(['react']);
    expect(did(call('exec', `tools.apply_patch(${JSON.stringify(patch)})`))).toEqual(['react']);
  });

  it('survive hostile names and unfinished input', () => {
    expect(did(bash('npm i constructor __proto__ @'), bash('constructor'), bash('cat <<X "'), call('Bash', null), write('/p/a.constructor'))).toEqual([]);
    const start = performance.now();
    for (const piece of ['"\\', "'", 'cmd:"', 'from ', 'cmd:\t', '<<A\n', '*** Add File: ']) {
      const text = piece.repeat(50_000);
      did(bash(text), call('exec', text), write('/p/a.ts', text), write('/p/a.py', text), call('apply_patch', '*** Begin Patch\n' + text));
    }
    expect(performance.now() - start).toBeLessThan(3000);
  });
});

describe('task tags', () => {
  it.each([
    ['fix the crash when the list is empty', 'debugging'],
    ['Refactor the auth module', 'refactoring'],
    ['please add a new endpoint for users', 'feature'],
    ['write unit tests for the parser', 'testing'],
    ['update the README', 'docs'],
    ['review this PR', 'review'],
  ])('%s -> %s', (text, tag) => {
    expect(asked(text)).toEqual([tag]);
  });

  it('do not follow from one word, a negated request or a later mention', () => {
    expect(asked('what is a bug?')).toEqual([]);
    expect(asked('Do not run the tests.')).toEqual([]);
    expect(asked('implement the review fixes from yesterday')).toEqual([]);
    expect(asked('hello', 'fix the error')).toEqual([]);
    expect(asked('hello', 'fix the error', 'now fix this other bug')).toEqual(['debugging']);
  });

  it('use the title, and only what the user typed', () => {
    expect(autoTags(session([user('go on')], 'Fix login crash'))).toEqual(['debugging']);
    expect(asked('<system-reminder>fix the bug</system-reminder>hello')).toEqual([]);
    expect(asked('/fix the bug')).toEqual([]);
    expect(asked('x'.repeat(700) + ' fix the bug')).toEqual([]);
    expect(autoTags(session([{ ...user('fix the bug'), role: 'assistant' }]))).toEqual([]);
    const result: PartIR = { kind: 'tool_result', toolCallId: 'c', content: 'fix the bug' };
    expect(autoTags(session([{ ...user(''), parts: [result] }]))).toEqual([]);
  });

  it('are at most two', () => {
    expect(asked('fix the bug, add a command, update the docs', 'fix the bug, add a command, update the docs')).toHaveLength(2);
  });
});
