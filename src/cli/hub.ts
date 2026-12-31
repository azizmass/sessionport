import type { Command } from 'commander';
import { restoreSession, trashDir } from '../hub/trash.js';
import { isLoopback, startHub } from '../hub/server.js';
import { openFile } from './graph.js';

interface HubCommandOptions {
  port: string;
  host: string;
  allowWrite?: boolean;
  open?: boolean;
  restore?: string;
}

export function registerHub(program: Command): void {
  program
    .command('hub')
    .description('Browse, search and manage the sessions of all tools in the browser')
    .option('-p, --port <port>', 'Port to listen on, 0 for any free one', '4664')
    .option('--host <host>', 'Address to listen on', '127.0.0.1')
    .option('--allow-write', 'Allow importing, deleting and tagging')
    .option('--open', 'Open it in the browser')
    .option('--restore <name>', `Put back a session deleted in the hub: a folder name in ${trashDir()}`)
    .action(async (options: HubCommandOptions) => {
      try {
        if (options.restore !== undefined) {
          const { tool, id } = restoreSession(options.restore);
          console.log(`Restored ${tool} session ${id}`);
          return;
        }
        const port = Number(options.port);
        if (!/^\d+$/.test(options.port) || port > 65535) throw new Error(`Not a port: ${options.port}`);

        const hub = await startHub({ port, host: options.host, allowWrite: options.allowWrite });
        console.log(`Session hub: ${hub.url}`);
        console.log(options.allowWrite ? 'Importing, deleting and tagging are allowed.' : 'Read-only. Add --allow-write to import, delete or tag.');
        if (!isLoopback(options.host)) {
          console.error(
            'Warning: the hub can be reached from other machines, over plain HTTP. Anyone who has this link can read ' +
              `all your sessions${options.allowWrite ? ' and delete them' : ''}, and so can anyone who sees the traffic.\n` +
              `Safer: listen on 127.0.0.1 and connect with ssh -L ${port || 4664}:127.0.0.1:${port || 4664} <this machine>`,
          );
        }
        console.log('Press Ctrl-C to stop.');
        if (options.open) openFile(hub.singleUseUrl());

        await new Promise<void>((resolve) => {
          for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => resolve());
        });
        await hub.close();
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exitCode = 1;
      }
    });
}
