import { readFileSync } from 'fs';
import { z } from 'zod';

const rates = z
  .object({
    input: z.number().nonnegative(),
    output: z.number().nonnegative(),
    /** Left out: billed as input. */
    cacheRead: z.number().nonnegative().optional(),
    /** Left out: billed as input. */
    cacheWrite: z.number().nonnegative().optional(),
    /** Left out: billed as cacheWrite. */
    cacheWrite1h: z.number().nonnegative().optional(),
  })
  .strict();

const modelPrice = rates.extend({
  /** Rates for a whole request whose prompt, cached tokens included, is larger than `above` tokens. */
  long: rates.extend({ above: z.number().positive() }).strict().optional(),
  /** Rates that applied before a dated price change. */
  earlier: rates.extend({ until: z.string().date() }).strict().optional(),
});

const priceTable = z.record(modelPrice);

/** USD per million tokens. */
export type Rates = z.infer<typeof rates>;
export type ModelPrice = z.infer<typeof modelPrice>;
export type Pricing = Record<string, ModelPrice>;

const r = (input: number, output: number, cacheRead?: number, cacheWrite?: number, cacheWrite1h?: number): Rates => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  cacheWrite1h,
});
const FREE = r(0, 0, 0, 0);
const OPUS_5_5 = r(4, 20, 0.2, 5, 8);
const OPUS_4_5 = r(5, 25, 0.5, 6.25, 10);
const OPUS_4 = r(15, 75, 1.5, 18.75, 30);
const SONNET_5_5 = r(2, 10, 0.1, 2.5, 4);
const SONNET_4 = r(3, 15, 0.3, 3.75, 6);

/**
 * List prices read on 2026-12-31. Batch, priority, fast-mode, regional and
 * storage charges are not modelled.
 *
 * shortcut: one price per model id, although OpenCode Zen and Go can differ for
 * the same id; key by provider when an estimate has to match a Zen invoice.
 */
export const DEFAULT_PRICING: Pricing = {
  // https://platform.claude.com/docs/en/about-claude/pricing
  'claude-fable-5-2': r(8, 40, 0.2, 10, 16),
  'claude-fable-5-1': r(10, 50, 0.25, 12.5, 20),
  'claude-fable-5': r(10, 50, 1, 12.5, 20),
  'claude-opus-5-6': OPUS_5_5,
  'claude-opus-5-5': OPUS_5_5,
  'claude-opus-5': OPUS_4_5,
  'claude-opus-4-8': OPUS_4_5,
  'claude-opus-4-7': OPUS_4_5,
  'claude-opus-4-6': OPUS_4_5,
  'claude-opus-4-5': OPUS_4_5,
  'claude-opus-4-1': OPUS_4,
  'claude-opus-4': OPUS_4,
  'claude-sonnet-5-6': SONNET_5_5,
  'claude-sonnet-5-5': SONNET_5_5,
  'claude-sonnet-5': r(2, 10, 0.2, 2.5, 4),
  'claude-sonnet-4-6': SONNET_4,
  'claude-sonnet-4-5': SONNET_4,
  'claude-sonnet-4': SONNET_4,
  'claude-haiku-5-5': { ...r(0.1, 0.5, 0.01, 0.125, 0.2), long: { above: 100_000, ...r(0.5, 2.5, 0.05, 0.625, 1) } },
  'claude-haiku-4-5': r(1, 5, 0.1, 1.25, 2),

  // https://developers.openai.com/api/docs/pricing (standard tier, 30-minute cache writes)
  'gpt-5.6-sol': { ...r(5, 30, 0.5, 6.25), long: { above: 272_000, ...r(10, 45, 1, 12.5) } },
  'gpt-5.6-terra': { ...r(2, 12, 0.2, 2.5), long: { above: 272_000, ...r(4, 18, 0.4, 5) } },
  'gpt-5.6-luna': { ...r(0.2, 1.2, 0.02, 0.25), long: { above: 272_000, ...r(0.4, 1.8, 0.04, 0.5) } },
  'gpt-5.5': { ...r(5, 30, 0.5), long: { above: 272_000, ...r(10, 45, 1) } },
  'gpt-5.4': { ...r(2.5, 15, 0.25), long: { above: 272_000, ...r(5, 22.5, 0.5) } },
  'gpt-5.4-mini': r(0.75, 4.5, 0.075),
  'gpt-5.4-nano': r(0.2, 1.25, 0.02),
  'gpt-5.3-codex': r(1.75, 14, 0.175),
  'gpt-5.2': r(1.75, 14, 0.175),
  'gpt-5.1': r(1.25, 10, 0.125),

  // https://cloud.google.com/vertex-ai/generative-ai/pricing (global endpoint)
  'gemini-3.8-flash': { ...r(1.5, 7.5, 0.15), earlier: { until: '2027-01-01', ...r(0.75, 3.75, 0.075) } },
  'gemini-3.5-flash': r(1.5, 9, 0.15),
  'gemini-3.1-flash-lite': r(0.25, 1.5, 0.025),
  'gemini-4-argon': { ...r(4, 20, 0.2), earlier: { until: '2026-12-01', ...r(2, 10, 0.1) } },

  // https://opencode.ai/inference/go/v1/models (Go list; DeepSeek off-peak, peak hours cost twice as much)
  'qwen3.7-plus': { ...r(0.4, 1.6, 0.04, 0.5), long: { above: 256_000, ...r(1.2, 4.8, 0.12, 1.5) } },
  'qwen3.8-flash': r(0.15, 0.47, 0.016, 0.2),
  'glm-5.3-flash': r(0.15, 0.5, 0.03),
  'glm-5.3': r(1.4, 4.4, 0.26),
  'deepseek-v4.1-flash': r(0.15, 0.6, 0.003),
  'deepseek-v4-pro': r(0.66, 1.98, 0.022),
  'kimi-k3': r(3, 15, 0.3, 3),
  'kimi-k3.1-pro': r(2, 10, 0.2, 2),
  'kimi-k3.2-flash': r(0.3, 1.2, 0.006, 0.3),
  'minimax-m3': { ...r(0.3, 1.2, 0.06), long: { above: 512_000, ...r(0.6, 2.4, 0.12) } },

  // https://opencode.ai/docs/console/models/ (Zen)
  'kimi-k2.6': r(0.95, 4, 0.16),
  'grok-4.5': { ...r(2, 6, 0.3), long: { above: 200_000, ...r(4, 12, 0.6) } },
  'big-pickle': FREE,
  'deepseek-v4.1-flash-free': FREE,

  // No longer offered; last price in the history of the same OpenCode docs
  // (https://github.com/anomalyco/opencode, zen.mdx, go.mdx and models.mdx).
  'glm-5.2': r(1.4, 4.4, 0.26),
  'kimi-k2.7-code': r(0.95, 4, 0.19),
  'deepseek-v4-flash-free': FREE,
  'nemotron-3-ultra-free': FREE,
  'muse-spark-1.3-contributor-free': FREE,
  'beam-free': FREE,
};

/** Accepts `vendor/model`, a dated release id and Claude Code's `[1m]` suffix for a listed model. */
export function findPrice(model: string, pricing: Pricing): ModelPrice | undefined {
  const name = model.replace(/^.*\//, '').replace(/\[1m\]$/, '');
  for (const key of [model, name, name.replace(/-\d{8}$/, '')]) {
    if (Object.hasOwn(pricing, key)) return pricing[key];
  }
  return undefined;
}

/** The default table, with the models of a JSON file in the same shape added or replaced. */
export function loadPricing(file?: string): Pricing {
  if (!file) return DEFAULT_PRICING;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf-8'));
  } catch (err) {
    throw new Error(`Cannot read pricing file ${file}: ${(err as Error).message}`);
  }
  const result = priceTable.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`Invalid pricing file ${file}: ${issue.path.join('.') || 'file'}: ${issue.message}`);
  }
  return { ...DEFAULT_PRICING, ...result.data };
}
