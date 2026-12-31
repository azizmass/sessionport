import type { ZodType } from 'zod';

export const DEFAULT_MODEL = 'claude-haiku-5-5';
const TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 4;

/** The API could not be reached or refused the request. The next request would fail too. */
export class ApiError extends Error {}

/** The model answered, but not with something usable. Other requests may still succeed. */
export class ModelReplyError extends Error {}

export interface AskOptions<T> {
  model?: string;
  system: string;
  prompt: string;
  /** JSON Schema the API is asked to follow. */
  schema: object;
  /** Checks the reply again here, since the reply is untrusted. */
  reply: ZodType<T>;
}

export function modelName(option?: string): string {
  return option || process.env.SESSIONPORT_MODEL || DEFAULT_MODEL;
}

export function requireApiKey(): string {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('--llm needs an Anthropic API key in ANTHROPIC_API_KEY.');
  return key;
}

function apiUrl(): string {
  const base = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
  return `${base.replace(/\/+$/, '')}/v1/messages`;
}

async function post(body: string): Promise<{ res: Response; text: string }> {
  const headers = {
    'content-type': 'application/json',
    'x-api-key': requireApiKey(),
    'anthropic-version': '2026-10-21',
  };
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    let text: string;
    try {
      res = await fetch(apiUrl(), { method: 'POST', headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
      text = await res.text();
    } catch (err) {
      const cause = (err as Error).cause as Error | undefined;
      throw new ApiError(`Cannot reach the Anthropic API: ${cause?.message ?? (err as Error).message}`);
    }
    const busy = res.status === 429 || res.status >= 500;
    if (!busy || attempt === MAX_ATTEMPTS) return { res, text };
    const wait = Number(res.headers.get('retry-after')) || 2 ** (attempt - 1);
    await new Promise((done) => setTimeout(done, Math.min(wait, 30) * 1000));
  }
}

/** One question to the Anthropic Messages API, answered as checked JSON. */
export async function askModel<T>(options: AskOptions<T>): Promise<T> {
  const { res, text } = await post(
    JSON.stringify({
      model: modelName(options.model),
      // Thinking counts towards this limit, so a short answer still needs room.
      max_tokens: 8000,
      system: options.system,
      // Cutting an excerpt can split an emoji, and half of one is not valid text.
      messages: [{ role: 'user', content: Buffer.from(options.prompt).toString() }],
      output_config: { format: { type: 'json_schema', schema: options.schema } },
    }),
  );
  let body: {
    error?: { message?: string };
    stop_reason?: string;
    content?: { type?: string; text?: string }[];
  } | null = null;
  try {
    body = JSON.parse(text);
  } catch {
    // reported below: by status, or as a reply without an answer
  }
  if (!res.ok) throw new ApiError(`Anthropic API error ${res.status}: ${body?.error?.message ?? res.statusText}`);
  if (body?.stop_reason !== 'end_turn') {
    throw new ModelReplyError(`The model gave no answer (${body?.stop_reason ?? 'unreadable reply'}).`);
  }
  const blocks = Array.isArray(body.content) ? body.content : [];
  const answer = blocks.filter((b) => b?.type === 'text').at(-1)?.text ?? '';
  let json: unknown;
  try {
    json = JSON.parse(answer);
  } catch {
    throw new ModelReplyError('The model did not answer with JSON.');
  }
  const checked = options.reply.safeParse(json);
  if (!checked.success) throw new ModelReplyError('The model answered in an unexpected shape.');
  return checked.data;
}
