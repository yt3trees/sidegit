const { defineConfig } = require('@playwright/test');
const { pathToFileURL } = require('node:url');

module.exports = defineConfig({
  testDir: './tests',
  workers: 2,
  timeout: 15000,
  use: {
    baseURL: pathToFileURL(__dirname + '/ui/').href,
    channel: process.platform === 'win32' ? 'msedge' : undefined,
    viewport: { width: 368, height: 760 },
    actionTimeout: 5000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
