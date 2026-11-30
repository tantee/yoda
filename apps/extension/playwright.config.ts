import { defineConfig } from '@playwright/test'

/** The extension's e2e (plan B12): Chromium with the unpacked e2e build, against a stub Yoda. */
export default defineConfig({
  testDir: 'e2e',
  testMatch: /.*\.spec\.ts/,
  timeout: 120_000,
  workers: 1,
  // One retry in CI only (a real browser on a shared runner), with a trace of the retry for the report; a test that
  // passes on its retry is listed as flaky. Locally a failure fails, with its trace.
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: { trace: process.env.CI ? 'on-first-retry' : 'retain-on-failure' },
})
