import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PORT = 5199;
// Use a locally cached Chromium if the bundled revision is not installed.
const cachedChrome = join(homedir(), '.cache/ms-playwright/chromium-1248/chrome-linux64/chrome');
const executablePath = process.env.PW_CHROMIUM_PATH ?? (existsSync(cachedChrome) ? cachedChrome : undefined);

export default defineConfig({
  testDir: 'e2e',
  timeout: 180_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1600, height: 1000 },
    launchOptions: { executablePath, args: ['--autoplay-policy=no-user-gesture-required'] },
    acceptDownloads: true,
  },
  webServer: {
    command: `npx vite build && node server/main.ts`,
    url: `http://localhost:${PORT}`,
    env: { PORT: String(PORT), DATA_DIR: 'test-results/e2e-data' },
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
