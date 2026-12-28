// Stand-in for playwright-core 1.66.1 in the axe plugin samples. It fetches each page
// over HTTP instead of rendering it, and fails like the real one: a missing Chromium
// (no .browser file here), a missing Google Chrome (any channel), and network errors.
const fs = require('fs');
const http = require('http');
const path = require('path');

const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(require('os').homedir(), 'Library/Caches/ms-playwright');
const netError = { ECONNRESET: 'ERR_EMPTY_RESPONSE', ECONNREFUSED: 'ERR_CONNECTION_REFUSED' };

function newPage() {
  return {
    html: '',
    url: '',
    goto(url, { timeout = 30000 } = {}) {
      return new Promise((resolve, reject) => {
        const fail = (code) => reject(new Error(`page.goto: net::${code} at ${url}\nCall log:\n  - navigating to "${url}", waiting until "load"\n`));
        const req = http.get(url, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (d) => { body += d; });
          res.on('end', () => { this.html = body; this.url = url; resolve({ status: () => res.statusCode }); });
        });
        req.setTimeout(timeout, () => { req.destroy(); reject(new Error(`page.goto: Timeout ${timeout}ms exceeded.`)); });
        req.on('error', (e) => fail(netError[e.code] || 'ERR_FAILED'));
      });
    },
    waitForTimeout: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

exports.chromium = {
  async launch(opts = {}) {
    if (opts.channel) {
      throw new Error(`browserType.launch: Chromium distribution '${opts.channel}' is not found at /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\nRun "npx playwright install ${opts.channel}"`);
    }
    if (!fs.existsSync(path.join(__dirname, '.browser'))) {
      throw new Error(`browserType.launch: Executable doesn't exist at ${browsers}/chromium_headless_shell-1260/chrome-headless-shell-mac-arm64/chrome-headless-shell\n`
        + '║ Looks like Playwright was just installed or updated.       ║\n║ Please run the following command to download new browsers: ║\n║     npx playwright install                                 ║');
    }
    return {
      version: () => '161.0.8219.4',
      newContext: async () => ({ newPage: async () => newPage() }),
      close: async () => {},
    };
  },
};
