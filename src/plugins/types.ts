import type { Reader } from '../readers/types.js';
import type { Importer } from '../importers/types.js';
import type { SessionIR } from '../ir/types.js';
import type { LoadedSession } from '../tools.js';

/** Turns a session into the contents of one file. */
export interface Renderer {
  /** What the user types after `--to`. */
  readonly target: string;
  /** File extension without the leading dot. */
  readonly extension: string;
  render(session: SessionIR, options?: { compacted?: boolean }): string;
}

export interface Analyzer {
  readonly name: string;
  readonly description?: string;
  /** Sessions are read one at a time as they are iterated. A result that is not a string is printed as JSON. */
  analyze(sessions: Iterable<LoadedSession>): unknown | Promise<unknown>;
}

/** The default export of a plugin module. */
export interface Plugin {
  readonly name: string;
  readonly readers?: Reader[];
  readonly importers?: Importer[];
  readonly renderers?: Renderer[];
  readonly analyzers?: Analyzer[];
}
