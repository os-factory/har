#!/usr/bin/env node
/**
 * Bundle the CLI into dist/index.js and copy the scaffold templates next to it.
 *
 * HAR_SENTRY_DSN (optional) is baked into the bundle at build time. The release workflow sets it,
 * so the published package reports crashes to the HAR maintainers; a source build without it
 * reports nowhere, and one with your own DSN reports to your Sentry project.
 *
 * The `har env status --watch` dashboard is two more files, loaded only when it opens:
 * dist/tui.mjs (Ink is ESM-only and its layout engine uses top-level await, which a
 * CommonJS bundle cannot hold) and dist/tui-collector.js (the worker thread that reads
 * project status off the UI thread).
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

await build({
  entryPoints: ['src/cli/tui/index.tsx'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  outfile: 'dist/tui.mjs',
  jsx: 'automatic',
  minify: true,
  // Bundled CommonJS dependencies (zod helpers, yaml) still call require().
  banner: { js: "import { createRequire as __harCreateRequire } from 'module'; const require = __harCreateRequire(import.meta.url);" },
  define: { 'process.env.NODE_ENV': '"production"', __HAR_SENTRY_DSN__: JSON.stringify(dsn) },
  plugins: [
    {
      // Ink loads React DevTools only when DEV=true; the dashboard never ships it.
      name: 'no-react-devtools',
      setup(b) {
        b.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: 'react-devtools-core', namespace: 'har-empty' }));
        b.onLoad({ filter: /.*/, namespace: 'har-empty' }, () => ({ contents: 'export default {}' }));
      },
    },
  ],
  logLevel: 'warning',
});

await build({
  entryPoints: ['src/cli/tui/collector-worker.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  outfile: 'dist/tui-collector.js',
  define: { __HAR_SENTRY_DSN__: JSON.stringify(dsn) },
  logLevel: 'warning',
});

rmSync('dist/templates', { recursive: true, force: true });
cpSync('src/templates', 'dist/templates', { recursive: true });

console.log(`Built dist/index.js (error reporting: ${dsn ? 'DSN configured' : 'no DSN'})`);
