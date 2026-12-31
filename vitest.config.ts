import { existsSync } from 'fs';
import { tmpdir } from 'os';
import { resolve } from 'path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    // os.homedir() ignores process.env.HOME inside worker threads, so tests need real
    // processes, and a home of their own, to stay out of the developer's sessions.
    pool: 'forks',
    env: {
      HOME: resolve('test/.home'),
      // SQLite flushes to disk on every commit; on a busy disk that alone times tests out.
      TMPDIR: existsSync('/dev/shm') ? '/dev/shm' : tmpdir(),
    },
  },
});
