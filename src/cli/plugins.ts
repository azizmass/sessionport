import type { Command } from 'commander';
import { installPlugin, loadedPlugins, pluginsDir, removePlugin } from '../plugins/loader.js';
import type { Plugin } from '../plugins/types.js';
import { getAnalyzer, getReader, listAnalyzers, readSessions } from '../tools.js';

function provides(plugin: Plugin): string {
  const groups: [string, string[]][] = [
    ['readers', (plugin.readers ?? []).map((r) => r.tool)],
    ['importers', (plugin.importers ?? []).map((i) => i.target)],
    ['renderers', (plugin.renderers ?? []).map((r) => r.target)],
    ['analyzers', (plugin.analyzers ?? []).map((a) => a.name)],
  ];
  return groups
    .filter(([, names]) => names.length)
    .map(([kind, names]) => `${kind}: ${names.join(', ')}`)
    .join('; ');
}

export function registerPlugins(program: Command): void {
  const plugin = program.command('plugin').description('Manage plugins: extra readers, importers, renderers and analyzers');

  plugin
    .command('install')
    .description('Install a plugin from npm')
    .argument('<npm-package>', 'Package name, optionally with a version: name@1.2.3')
    .action(async (spec: string) => {
      console.error('⚠️  A plugin runs with your full user rights every time sessionport starts. Install only packages you trust.');
      const { source, plugin: installed, error } = await installPlugin(spec);
      if (!installed) {
        throw new Error(`${source} was installed but does not work: ${error}\nRemove it with: sessionport plugin remove ${source}`);
      }
      console.log(`✅ Installed ${installed.name} (${source})\n   ${provides(installed)}`);
    });

  plugin
    .command('list')
    .description('List plugins, what they provide, and why any failed to load')
    .action(() => {
      const plugins = loadedPlugins();
      if (plugins.length === 0) {
        console.log(`No plugins in ${pluginsDir()}.`);
        return;
      }
      for (const { source, kind, plugin: loaded, error } of plugins) {
        const from = kind === 'package' ? `npm: ${source}` : source;
        console.log(loaded ? `${loaded.name}  (${from})\n  ${provides(loaded)}` : `❌ ${from}\n  ${error}`);
      }
    });

  plugin
    .command('remove')
    .description('Remove a plugin')
    .argument('<name>', 'Name shown by `plugin list`, or the file or package name')
    .action(async (name: string) => {
      const kept = await removePlugin(name);
      console.log(kept ? `✅ Disabled ${name}. The file is kept at ${kept}` : `✅ Removed ${name}`);
    });

  program
    .command('analyze')
    .description('Run an analyzer added by a plugin over your sessions')
    .argument('[name]', 'Analyzer to run; leave out to list them')
    .argument('[source]', 'Only sessions from this source tool')
    .action(async (name?: string, source?: string) => {
      if (!name) {
        const analyzers = listAnalyzers();
        if (!analyzers.length) console.log('No analyzers installed. They come from plugins: sessionport plugin --help');
        for (const a of analyzers) console.log(`${a.name}${a.description ? `  ${a.description}` : ''}`);
        return;
      }
      const analyzer = getAnalyzer(name);
      if (source) getReader(source);
      const result = await analyzer.analyze(readSessions(source ? [source] : undefined));
      if (result !== undefined) console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    });
}
