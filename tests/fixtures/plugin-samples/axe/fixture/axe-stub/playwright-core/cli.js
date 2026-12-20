#!/usr/bin/env node
// Stand-in for `playwright-core install chromium-headless-shell`: creates .browser, or
// fails like a download that cannot reach the CDN when .download-fails exists.
const fs = require('fs');
const path = require('path');
if (process.argv[2] !== 'install') process.exit(1);
if (fs.existsSync(path.join(__dirname, '.download-fails'))) {
  console.error('Error: Failed to download Chrome Headless Shell 161.0.8219.4 (playwright chromium-headless-shell v1260), caused by\nError: Download failure, code=1');
  process.exit(1);
}
fs.writeFileSync(path.join(__dirname, '.browser'), '');
console.log('Chrome Headless Shell 161.0.8219.4 (playwright chromium-headless-shell v1260) downloaded');
