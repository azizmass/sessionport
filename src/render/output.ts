import { mkdirSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import type { SessionIR } from '../ir/types.js';
import type { Renderer } from '../plugins/types.js';

export function outputPath({ target, extension }: Renderer, baseName: string, outputDir: string): string {
  const safeName = baseName.replace(/[^a-z0-9_-]/g, '_');
  const suffix = target === 'json' || target === 'markdown' ? '' : `_to_${target}`;
  return join(resolve(outputDir), `${safeName}${suffix}.${extension}`);
}

/** Render a session into `outputDir` and return the path written. */
export function writeOutput(
  session: SessionIR,
  renderer: Renderer,
  baseName: string,
  outputDir: string,
  compacted = false,
): string {
  const content: unknown = renderer.render(session, { compacted });
  if (typeof content !== 'string') throw new Error(`Renderer "${renderer.target}" did not return text`);

  const outPath = outputPath(renderer, baseName, outputDir);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, content, 'utf-8');
  return outPath;
}
