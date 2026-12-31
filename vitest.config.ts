import { resolve } from 'path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    // os.homedir() ignores process.env.HOME inside worker threads, so tests need real
    // processes, and a home of their own, to stay out of the developer's sessions.
    pool: 'forks',
    env: { HOME: resolve('test/.home') },
  },
});
