import * as fs from 'fs';
import * as path from 'path';
import { getHarnessDir, readManifest } from './manifest';

export function harnessExists(repoPath: string): boolean {
  return fs.existsSync(path.join(getHarnessDir(repoPath), 'stages.json'));
}

export { readManifest };
