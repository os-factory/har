import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface ThreeWayMergeResult {
  content: string;
  /** Overlapping edits: `content` carries conflict markers. */
  conflict: boolean;
}

/**
 * Three-way line merge of `theirs`' changes (relative to `base`) onto `ours`,
 * via `git merge-file`. `union` resolves overlaps by keeping both sides
 * (never a conflict). Returns null when git cannot run the merge.
 */
export function threeWayMerge(
  ours: string,
  base: string,
  theirs: string,
  options: { union?: boolean } = {},
): ThreeWayMergeResult | null {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-merge-'));
  try {
    const files = { ours, base, theirs };
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(tmpDir, name), content);
    }
    const result = spawnSync(
      'git',
      [
        'merge-file', '-p', ...(options.union ? ['--union'] : []),
        '-L', 'installed', '-L', 'base', '-L', 'template',
        path.join(tmpDir, 'ours'), path.join(tmpDir, 'base'), path.join(tmpDir, 'theirs'),
      ],
      { encoding: 'utf8' },
    );
    // Exit status: 0 clean, >0 number of conflicts, <0 (255 here) error.
    if (result.error || result.status === null || result.status > 127) return null;
    return { content: result.stdout, conflict: result.status > 0 };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
