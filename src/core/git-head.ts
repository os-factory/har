import { execFileSync } from 'child_process';

/** HEAD's short sha and subject, or undefined outside a git checkout or before the first commit. */
export function readHeadCommit(repoPath: string): { sha: string; subject: string } | undefined {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%h%x09%s'], {
      cwd: repoPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const tab = out.indexOf('\t');
    if (tab <= 0) return undefined;
    return { sha: out.slice(0, tab), subject: out.slice(tab + 1) };
  } catch {
    return undefined;
  }
}
