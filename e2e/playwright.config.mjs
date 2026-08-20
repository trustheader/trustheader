import { defineConfig } from '@playwright/test';

import { readHarnessEnvironment } from './harness-environment.mjs';

const environment = readHarnessEnvironment();

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.mjs',
  forbidOnly: true,
  reporter: 'list',
  outputDir: 'test-results/browser',
  use: {
    baseURL: environment.baseURL,
    browserName: 'chromium',
    screenshot: 'off',
    trace: 'off',
    video: 'off',
  },
});
