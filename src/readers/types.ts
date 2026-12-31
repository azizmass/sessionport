import type { SessionIR } from '../ir/types.js';

export interface SessionSummary {
  id: string;
  title: string;
  tool: string;
  createdAt: number;
  updatedAt: number;
  model?: string;
  path: string;
  /** Text of the final message, used as a title fallback when the session has none. */
  lastMessage?: string;
  /**
   * Whether the session recorded a plan. Left undefined by readers that
   * cannot tell cheaply, which is not the same as a known false.
   */
  hasPlan?: boolean;
}

export interface SessionStamp {
  id: string;
  /** Changes whenever the session does. Only compared for equality. */
  stamp: string;
}

export interface Reader {
  readonly tool: string;
  /** Every session with its stamp, without reading the sessions. */
  sessionStamps?(): SessionStamp[];
  listSessions(): SessionSummary[];
  readSession(id: string): SessionIR;
}
