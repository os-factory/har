#!/usr/bin/env node
/**
 * Bundle the CLI into dist/index.js and copy the scaffold templates next to it.
 *
 * HAR_SENTRY_DSN (optional) is baked into the bundle at build time. The release workflow sets it,
 * so the published package reports crashes to the HAR maintainers; a source build without it
 * reports nowhere, and one with your own DSN reports to your Sentry project.
 */
import { build } from 'esbuild';
import { cpSync, rmSync } from 'node:fs';

const dsn = (process.env.HAR_SENTRY_DSN ?? '').trim();

await build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  outfile: 'dist/index.js',
  banner: { js: '#!/usr/bin/env node' },
  define: { __HAR_SENTRY_DSN__: JSON.stringify(dsn) },
  logLevel: 'warning',
});

rmSync('dist/templates', { recursive: true, force: true });
cpSync('src/templates', 'dist/templates', { recursive: true });

console.log(`Built dist/index.js (error reporting: ${dsn ? 'DSN configured' : 'no DSN'})`);
