import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  // A cold CI container can miss an audio-startup deadline once; the report marks it flaky.
  retries: process.env.CI ? 1 : 0,
  use: {
    baseURL: 'http://127.0.0.1:4371',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        // The full browser implements window focus changes between background tabs.
        channel: 'chromium',
        launchOptions: { executablePath: process.env.CHROMIUM_PATH },
      },
    },
    {
      name: 'mobile-chromium',
      grep: /@mobile/,
      use: { ...devices['Pixel 7'], launchOptions: { executablePath: process.env.CHROMIUM_PATH } },
    },
    { name: 'firefox', use: devices['Desktop Firefox'] },
    { name: 'webkit', use: devices['Desktop Safari'] },
  ],
  webServer: {
    command: 'node tests/server.ts',
    url: 'http://127.0.0.1:4371/',
    reuseExistingServer: false,
  },
});
