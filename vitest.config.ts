import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The integration suite boots DuckDB several times per preset.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // Native DuckDB bindings are safest in a forked process.
    pool: 'forks',
  },
});
