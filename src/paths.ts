import { homedir } from 'os';
import { join } from 'path';

export function claudeProjectsDir(): string {
  return join(homedir(), '.claude', 'projects');
}

export function opencodeDbPath(): string {
  return join(homedir(), '.local', 'share', 'opencode', 'opencode.db');
}

export function codexDir(): string {
  return join(homedir(), '.codex');
}

export function codexIndexPath(): string {
  return join(codexDir(), 'session_index.jsonl');
}

/** Cursor's per-user data, where VS Code would keep its own. */
export function cursorUserDir(): string {
  const config = process.platform === 'darwin' ? join('Library', 'Application Support') : '.config';
  return join(homedir(), config, 'Cursor', 'User');
}

/** sessionport's own config and state: tags, plugins, sync manifests. */
export function sessionportDir(): string {
  return join(homedir(), '.config', 'sessionport');
}

export function graphDbPath(): string {
  return join(sessionportDir(), 'graph.db');
}
