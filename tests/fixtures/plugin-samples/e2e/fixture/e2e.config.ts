import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { gateway } from 'ai';

export default {
  // Agent steps replay their recordings in .e2e/cache; a step with no recording calls this model.
  agents: { default: { model: gateway('openai/gpt-6-luna-fast') } },
  // The stage sets APP_URL to the slot's app. The default is a closed port, so a missing app fails fast.
  targets: [{ engine: web(), app: { url: process.env.APP_URL ?? 'http://127.0.0.1:39999' } }],
} satisfies E2EConfig;
