import { applyHermeticEnv } from './hermetic-env';

// Runs in the jest parent before workers fork, so the real process environment (what
// os.homedir() and every spawned git / bash / har child read) is the hermetic one.
// A per-file setup cannot do this: jest hands each test file a copy of process.env.
export default function globalSetup(): void {
  const { root } = applyHermeticEnv();
  process.env.HAR_TEST_HERMETIC_ROOT = root;
}
