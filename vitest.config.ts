import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 180_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    // Small upload limit so the "too large" path can be tested quickly.
    env: { CV_MAX_AUDIO_BYTES: String(20 * 1024 * 1024) },
  },
});
