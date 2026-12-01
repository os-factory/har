import * as fs from 'fs';

export default function globalTeardown(): void {
  const root = process.env.HAR_TEST_HERMETIC_ROOT;
  if (root) fs.rmSync(root, { recursive: true, force: true });
}
