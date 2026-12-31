// Example sessionport plugin. Copy it to ~/.config/sessionport/plugins/ and try:
//   sessionport list notes
//   sessionport export claude <id> --to text
//   sessionport analyze messages claude
//
// In TypeScript: `import type { Plugin } from 'sessionport'` gives the types.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const dir = () => join(homedir(), 'notes');

export default {
  name: 'example',

  // A source: every ~/notes/*.txt becomes a session with one user message.
  readers: [
    {
      tool: 'notes',
      listSessions() {
        return readdirSync(dir())
          .filter((file) => file.endsWith('.txt'))
          .map((file) => {
            const path = join(dir(), file);
            const time = statSync(path).mtimeMs;
            return { id: file, title: file, tool: 'notes', createdAt: time, updatedAt: time, path };
          });
      },
      readSession(id) {
        const summary = this.listSessions().find((s) => s.id === id);
        if (!summary) throw new Error(`No note named ${id}`);
        const text = readFileSync(summary.path, 'utf-8');
        return {
          id,
          sourceTool: 'notes',
          title: summary.title,
          createdAt: summary.createdAt,
          updatedAt: summary.updatedAt,
          messages: [{ id: '1', role: 'user', timestamp: summary.createdAt, parts: [{ kind: 'text', text }] }],
        };
      },
    },
  ],

  // A file format: `--to text`.
  renderers: [
    {
      target: 'text',
      extension: 'txt',
      render: (session) =>
        session.messages
          .flatMap((m) => m.parts.filter((p) => p.kind === 'text').map((p) => `${m.role}: ${p.text}`))
          .join('\n\n'),
    },
  ],

  // A command: `sessionport analyze messages [source]`.
  analyzers: [
    {
      name: 'messages',
      description: 'Sessions and messages per tool',
      analyze(sessions) {
        const totals = {};
        for (const { tool, session } of sessions) {
          totals[tool] ??= { sessions: 0, messages: 0 };
          totals[tool].sessions += 1;
          totals[tool].messages += session.messages.length;
        }
        return totals;
      },
    },
  ],
};
