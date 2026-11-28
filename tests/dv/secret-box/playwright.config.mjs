import { defineConfig } from '@playwright/test';
import { resolve } from 'node:path';

const executablePath = process.env.SECRET_BOX_CHROMIUM_EXECUTABLE;

export default defineConfig({
  testDir: '.',
  outputDir: resolve(import.meta.dirname, '../../../.harness/test-results/secret-box-playwright'),
  use: {
    channel: 'chromium',
    locale: 'en-US',
    launchOptions: executablePath ? { executablePath } : {},
  },
});
