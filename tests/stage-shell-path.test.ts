import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runShellCommand } from '../src/utils/shell';

// BE-4049: a login shell reruns /etc/profile, which on macOS puts /usr/bin first
// (system ruby, python3) and on Debian replaces PATH. Stages keep the caller's PATH.
it("runs a stage command with the caller's PATH, in order", async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'har-stage-path-'));
  try {
    fs.writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\necho fake\n', { mode: 0o755 });
    const PATH = `${bin}:/usr/bin:/bin`;

    const result = await runShellCommand('echo "$PATH"; command -v python3', { env: { ...process.env, PATH } });

    expect(result.stdout).toBe(`${PATH}\n${path.join(bin, 'python3')}\n`);
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
});
