import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const workers = Number(process.env.AKASHIC_TEST_WORKERS) || undefined;

export default defineConfig({
  resolve: {
    alias: { obsidian: fileURLToPath(new URL('./tests/stubs/obsidian.ts', import.meta.url)) },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // CI caps parallel workers so the hosted runner is no more contended than local gates.
    ...(workers ? { maxWorkers: workers } : {}),
  },
});
