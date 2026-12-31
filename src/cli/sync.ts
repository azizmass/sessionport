import type { Command } from 'commander';
import { pull, push, status, type SyncFailure, type SyncOptions } from '../sync/index.js';

function printList(title: string, sessions: string[]): void {
  if (sessions.length === 0) return;
  console.log(`${title}:`);
  for (const session of sessions) console.log(`  ${session}`);
}

function printFailures(failed: SyncFailure[]): void {
  // Reasons can quote remote data, which must not reach the terminal as escape codes.
  for (const { session, reason } of failed) console.error(`Failed: ${session}: ${reason.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')}`);
  if (failed.length > 0) process.exitCode = 1;
}

async function runPush(options: SyncOptions): Promise<void> {
  const result = await push(options);
  options.onProgress?.('');
  console.log(`Uploaded ${result.uploaded.length}, unchanged ${result.unchanged}.`);
  printList('Newer on the remote, run "sync pull"', result.behind);
  printList(
    'Also continued on another machine; both versions are stored. "sync push --force" keeps this one, "sync pull --force" takes the other',
    result.conflicts,
  );
  printFailures(result.failed);
}

async function runPull(options: SyncOptions): Promise<void> {
  const result = await pull(options);
  options.onProgress?.('');
  console.log(`Downloaded ${result.downloaded.length}, unchanged ${result.unchanged}.`);
  if (result.backup) console.log(`Replaced local versions were copied to ${result.backup}`);
  printList('Changed here, run "sync push"', result.ahead);
  if (result.conflicts.length > 0) {
    printList(
      'Conflict, changed here and on the remote. "sync pull --force" takes the remote version, "sync push --force" keeps the local one',
      result.conflicts,
    );
    process.exitCode = 1;
  }
  printFailures(result.failed);
}

async function runStatus(options: SyncOptions): Promise<void> {
  const result = await status(options);
  console.log(
    `In sync: ${result.synced}, to push: ${result.toPush.length}, to pull: ${result.toPull.length}, conflicts: ${result.conflicts.length}.`,
  );
  printList('To push', result.toPush);
  printList('To pull', result.toPull);
  printList('Conflicts', result.conflicts);
  printFailures(result.failed);
}

export function registerSync(program: Command): void {
  const sync = program.command('sync').description('Back up sessions and sync them between machines');

  const add = (name: string, description: string, run: (options: SyncOptions) => Promise<void>, force?: string) => {
    const command = sync
      .command(name)
      .description(description)
      .option('-e, --endpoint <url>', 's3://, gs://, https:// or file:// URL (default: SESSIONPORT_ENDPOINT)')
      .option('-s, --source <tool>', 'Only this tool: claude, opencode, codex')
      .option('--encrypt', 'Require encryption with SESSIONPORT_PASSPHRASE')
      .option('--s3-endpoint <url>', 'S3-compatible server to use instead of AWS');
    if (force) command.option('--force', force);
    command.action(async (options: SyncOptions) => {
      // One line that rewrites itself; scripts and logs only get the summary.
      const onProgress = process.stderr.isTTY ? (m: string) => process.stderr.write(`\r\x1b[K${m}`) : undefined;
      try {
        await run({ ...options, onProgress });
      } catch (err) {
        onProgress?.('');
        console.error(`Sync failed: ${(err as Error).message}`);
        process.exitCode = 1;
      }
    });
  };

  add('push', 'Upload new and changed sessions', runPush, 'Keep the local version of sessions in conflict');
  add('pull', 'Download and restore new and changed sessions', runPull, 'Replace local sessions in conflict, after a backup');
  add('status', 'Compare local sessions with the endpoint', runStatus);
}
