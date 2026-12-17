import * as fs from 'fs';
import * as path from 'path';

export default function globalTeardown(): void {
  fs.rmSync(path.dirname(process.env.GIT_CONFIG_GLOBAL as string), { recursive: true, force: true });
}
