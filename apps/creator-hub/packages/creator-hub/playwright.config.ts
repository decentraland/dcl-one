import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Loaded so the @live tier can read E2E_PRIVATE_KEY / E2E_NAME / E2E_WALLET from a
// local .env.e2e. `.env*` is gitignored — never commit one.
const envFile = join(__dirname, '.env.e2e');
if (existsSync(envFile)) process.loadEnvFile(envFile);

export default defineConfig<{ appArgs: string[]; signedIn: boolean }>({
  testDir: './e2e',
  forbidOnly: !!process.env.CI,
  workers: 1,
  fullyParallel: false,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { outputFolder: 'playwright-report', open: 'never' }]],
  projects: [
    {
      name: 'electron-offline',
      grep: /@offline/,
      retries: process.env.CI ? 2 : 0,
      use: {
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
      },
    },
    {
      // Not @offline: creating a scene dispatches `installProject` -> `npm.install`, a real
      // registry install into the scene folder. These specs can therefore fail because npm is
      // slow or down rather than because the app broke, so they stay out of the PR-blocking
      // set — that is what keeps @offline's "cannot fail from someone else's outage" true.
      name: 'electron-scene',
      grep: /@scene/,
      retries: process.env.CI ? 1 : 0,
      timeout: 300_000,
      use: {
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
      },
    },
    {
      name: 'electron-live-auth',
      testMatch: /setup\//,
      retries: 0,
      timeout: 300_000,
      use: {
        appArgs: ['--env=dev'],
        trace: 'off',
        screenshot: 'off',
        video: 'off',
      },
    },
    {
      name: 'electron-live',
      grep: /@live/,
      dependencies: ['electron-live-auth'],
      retries: 0,
      timeout: 1_200_000,
      use: {
        appArgs: ['--env=dev'],
        signedIn: true,
        trace: 'off',
        screenshot: 'off',
        video: 'off',
      },
    },
  ],
});
