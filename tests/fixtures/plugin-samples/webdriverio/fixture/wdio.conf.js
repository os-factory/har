// WebdriverIO config for the sample's browser tests, as `npx wdio config` writes one.
export const config = {
  runner: 'local',
  specs: ['./test/specs/**/*.e2e.js'],
  maxInstances: 2,
  capabilities: [{ browserName: 'chrome', 'goog:chromeOptions': { args: ['--no-sandbox', '--disable-dev-shm-usage'] } }],
  logLevel: 'warn',
  baseUrl: 'http://localhost:4000',
  waitforTimeout: 5000,
  framework: 'mocha',
  reporters: ['spec'],
  mochaOpts: { ui: 'bdd', timeout: 60000 },
};
