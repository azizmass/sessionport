import { callInput } from './files.js';
import type { SessionIR } from './types.js';

/** Ids of the models a session used. */
export function sessionModels(session: SessionIR): string[] {
  const models = new Map([session.model, ...session.messages.map((m) => m.model)].map((m) => [m?.id, m?.provider]));
  // A Codex rollout may only name the provider, which its reader then repeats as the model.
  return [...models].flatMap(([id, provider]) => (id && id !== '<synthetic>' && id !== provider ? [id] : []));
}

/** Names of the agents a session handed work to. */
export function delegatedAgents(session: SessionIR): string[] {
  const names = new Set<string>();
  for (const part of session.messages.flatMap((m) => m.parts)) {
    const name =
      part.kind === 'agent' ? part.name : part.kind === 'tool_call' ? callInput(part).subagent_type : undefined;
    if (typeof name === 'string' && name) names.add(name);
  }
  return [...names];
}
