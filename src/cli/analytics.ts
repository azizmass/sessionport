import type { Command } from 'commander';
import { existsSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { analyze } from '../analytics/analyze.js';
import { loadPricing } from '../analytics/pricing.js';
import { renderAnalyticsCsv, renderAnalyticsText } from '../analytics/render.js';
import { sessionportDir } from '../paths.js';
import { getReader, readSessions, sourceNames } from '../tools.js';

const HOURS = { h: 1, d: 24, w: 24 * 7 };

export function parsePeriod(period: string): number {
  const match = /^([1-9]\d{0,3})([hdw])$/.exec(period);
  if (!match) throw new Error(`Invalid period: ${period}. Use a number and h, d or w, such as 24h, 7d or 4w`);
  return Number(match[1]) * HOURS[match[2] as keyof typeof HOURS] * 3_600_000;
}

interface AnalyticsOptions {
  period?: string;
  source?: string;
  format: string;
  out?: string;
  pricing?: string;
}

function runAnalytics(options: AnalyticsOptions): void {
  if (!['text', 'json', 'csv'].includes(options.format)) {
    throw new Error(`Unknown format: ${options.format}. Use: text, json, csv`);
  }
  if (options.source) getReader(options.source);
  const since = options.period ? Date.now() - parsePeriod(options.period) : undefined;
  const userPricing = join(sessionportDir(), 'pricing.json');
  const pricing = loadPricing(options.pricing ?? (existsSync(userPricing) ? userPricing : undefined));

  // A Codex index entry is not updated by later turns, so its date cannot rule a session out.
  const sessions = readSessions(options.source ? [options.source] : sourceNames(), undefined, (summary) =>
    since === undefined || summary.tool === 'codex' || summary.updatedAt >= since,
  );
  const analytics = analyze(sessions, { since, pricing });
  const output =
    options.format === 'json'
      ? JSON.stringify(analytics, null, 2) + '\n'
      : options.format === 'csv'
        ? renderAnalyticsCsv(analytics)
        : renderAnalyticsText(analytics) + '\n';

  if (options.out) {
    writeFileSync(options.out, output, 'utf-8');
    console.log(`Written: ${resolve(options.out)}`);
  } else {
    process.stdout.write(output);
  }
}

export function registerAnalytics(program: Command): void {
  program
    .command('analytics')
    .description('Show token usage, estimated cost and activity across sessions')
    .option('-p, --period <period>', 'Only count messages from the last period, e.g. 24h, 7d, 4w (default: all time)')
    .option('-s, --source <tool>', 'Only one source tool: claude, opencode, codex')
    .option('-f, --format <format>', 'Output format: text, json, csv', 'text')
    .option('-o, --out <file>', 'Write to a file instead of the terminal')
    .option('--pricing <file>', 'JSON file of model prices (default: ~/.config/sessionport/pricing.json if it exists)')
    .action((options: AnalyticsOptions) => {
      try {
        runAnalytics(options);
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exit(1);
      }
    });
}
