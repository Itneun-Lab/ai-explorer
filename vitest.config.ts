import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['src/web-client/**', 'src/remote-client/**'],
    environment: 'node',
    // The build runs these first: a busy PC must not fail it.
    testTimeout: 60_000,
    // File-heavy tests time out when all 20 threads run at once on a slow day
    // (CPU without turbo, 2026-12-17). 8 at a time takes no longer overall.
    maxWorkers: 8,
    minWorkers: 1,
  },
});
