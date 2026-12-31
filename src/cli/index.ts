#!/usr/bin/env node

import { createProgram } from './commands.js';
import { runWizard } from './wizard.js';
import { loadedPlugins, loadPlugins } from '../plugins/loader.js';

async function main() {
  const args = process.argv.slice(2);

  // Help and version do not need plugins; `plugin install` and `plugin remove` load them when they have to.
  const skipPlugins =
    args.some((a) => a === '--help' || a === '-h') ||
    ['--version', '-V', 'help'].includes(args[0]) ||
    (args[0] === 'plugin' && ['install', 'remove'].includes(args[1]));
  if (!skipPlugins) {
    // A promise a plugin forgot to handle would otherwise end the command halfway.
    const onStray = (err: unknown) => console.error(`Unhandled error, probably from a plugin: ${err}`);
    process.on('unhandledRejection', onStray);
    const plugins = await loadPlugins();
    if (!plugins.length) process.off('unhandledRejection', onStray);
    // `plugin list` shows the errors itself.
    if (args[0] !== 'plugin') {
      for (const p of plugins) if (p.error) console.error(`Skipped plugin ${p.source}: ${p.error}`);
    }
  }

  const program = createProgram();

  if (args.length === 0) {
    await runWizard();
    return;
  }

  await program.parseAsync(process.argv);
}

main().then(
  () => {
    // A timer or socket a plugin left open would keep the process alive, so end it once output
    // is flushed. This relies on every command action returning a promise until it is done.
    if (loadedPlugins().length) process.stdout.write('', () => process.exit());
  },
  (err) => {
    console.error('Error:', (err as Error).message);
    process.exit(1);
  },
);
