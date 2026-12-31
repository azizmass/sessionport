import type { MessageIR, SessionIR, TokenUsage } from '../ir/types.js';
import { DEFAULT_PRICING, findPrice, type Pricing } from './pricing.js';

export interface TokenTotals {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface Usage {
  tokens: TokenTotals;
  /** USD for the tokens whose model has a price; null when none of them has one. */
  cost: number | null;
  /** Tokens `cost` leaves out because their model has no price. */
  unpricedTokens: number;
}

export interface SessionUsage extends Usage {
  byModel: Record<string, Usage>;
}

export function emptyUsage(): Usage {
  return {
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
    unpricedTokens: 0,
  };
}

/**
 * USD at list prices for one request's tokens, or undefined when the model has
 * no price. Pass requests one by one: long prompts can have a higher rate, so
 * the cost of a sum is not the sum of the costs.
 */
export function estimateCost(
  tokens: TokenUsage,
  model: string,
  pricing: Pricing = DEFAULT_PRICING,
  at: number = Date.now(),
): number | undefined {
  const price = findPrice(model, pricing);
  if (!price) return undefined;
  const { input = 0, output = 0, reasoning = 0, cacheRead = 0, cacheWrite = 0 } = tokens;
  const rates =
    price.earlier && at < Date.parse(price.earlier.until)
      ? price.earlier
      : price.long && input + cacheRead + cacheWrite > price.long.above
        ? price.long
        : price;
  const longLived = Math.min(tokens.cacheWrite1h ?? 0, cacheWrite);
  const writeRate = rates.cacheWrite ?? rates.input;
  return (
    (input * rates.input +
      (output + reasoning) * rates.output +
      cacheRead * (rates.cacheRead ?? rates.input) +
      (cacheWrite - longLived) * writeRate +
      longLived * (rates.cacheWrite1h ?? writeRate)) /
    1_000_000
  );
}

export function messageModel(message: MessageIR, session: SessionIR): string {
  return message.model?.id ?? session.model?.id ?? 'unknown';
}

export function messageUsage(message: MessageIR, model: string, pricing: Pricing): Usage {
  const usage = emptyUsage();
  const t = usage.tokens;
  for (const key of ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'] as const) {
    t[key] = message.tokens?.[key] ?? 0;
    t.total += t[key];
  }
  usage.cost = estimateCost(message.tokens ?? {}, model, pricing, message.timestamp) ?? null;
  usage.unpricedTokens = usage.cost === null ? t.total : 0;
  return usage;
}

export function addUsage(sum: Usage, part: Usage): void {
  if (part.tokens.total === 0) return;
  if (sum.tokens.total === 0) sum.cost = part.cost;
  else if (part.cost !== null) sum.cost = (sum.cost ?? 0) + part.cost;
  sum.unpricedTokens += part.unpricedTokens;
  for (const key of Object.keys(sum.tokens) as (keyof TokenTotals)[]) sum.tokens[key] += part.tokens[key];
}

/** Subagents Claude keeps in separate files are not part of the session; see readClaudeSubagents. */
export function sessionUsage(session: SessionIR, pricing: Pricing = DEFAULT_PRICING): SessionUsage {
  const total = emptyUsage();
  const byModel = new Map<string, Usage>();
  for (const message of session.messages) {
    const model = messageModel(message, session);
    const usage = messageUsage(message, model, pricing);
    if (usage.tokens.total === 0) continue;
    addUsage(total, usage);
    if (!byModel.has(model)) byModel.set(model, emptyUsage());
    addUsage(byModel.get(model)!, usage);
  }
  return { ...total, byModel: Object.fromEntries(byModel) };
}
