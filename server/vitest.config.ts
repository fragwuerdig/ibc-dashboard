import { defineConfig } from 'vitest/config';

// Without an explicit config here, vitest walks up and picks up the
// frontend's vite.config.ts, which pulls in plugins this package does not
// install.
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    // The database-backed suites share one Postgres and truncate between
    // tests, so running files concurrently makes them clobber each other.
    fileParallelism: false,
  },
});
