import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Give every test (and every process it spawns) the same machine, whoever runs it.
 *
 * Tests run real git, bash and the har CLI. Without this they inherit the developer's
 * ~/.gitconfig (commit signing, hooksPath, default branch), git's env-var config
 * (GIT_CONFIG_COUNT/KEY/VALUE, GIT_DIR from a hook), login-shell dotfiles (`bash -lc`
 * stages source ~/.profile and ~/.bashrc), ~/.har preferences, ~/worktrees slots, a
 * `har env verify` slot surface, locale, time zone and colour settings.
 */

/** Test opt-in and debug switches that must survive the HAR_* scrub. */
const KEEP_HAR_VAR = /^HAR_((\w+_)?E2E(_\w+)?|TEST_\w+|SPAWN_TRACE)$/;

/** Slot surface exported by `.env.agent.<id>` / the stage runner under `har env verify`. */
const SLOT_SURFACE_VARS = [
  'AGENT_ID',
  'REPO_ROOT',
  'WORKTREE_DIR',
  'WORK_DIR',
  'ENV_FILE',
  'NODE_BIN',
  'NPM_BIN',
];

const GIT_CONFIG = `[user]
	name = HAR Test
	email = har-test@example.com
[init]
	defaultBranch = main
[commit]
	gpgsign = false
[tag]
	gpgsign = false
[core]
	autocrlf = false
[advice]
	detachedHead = false
[protocol "file"]
	allow = always
`;

export interface HermeticEnv {
  root: string;
  home: string;
  gitConfigPath: string;
}

function shouldScrub(name: string): boolean {
  if (name.startsWith('GIT_')) return true;
  if (/^(HAR|HARNESS)_/.test(name)) return !KEEP_HAR_VAR.test(name);
  if (/^npm_(config|lifecycle|package)_/i.test(name)) return true;
  if (/^(LC_\w+|LANGUAGE)$/.test(name)) return true;
  if (/^XDG_(CONFIG|CACHE|DATA|STATE)_HOME$/.test(name)) return true;
  if (/^OTEL_/.test(name)) return true;
  return SLOT_SURFACE_VARS.includes(name);
}

export function applyHermeticEnv(env: NodeJS.ProcessEnv = process.env): HermeticEnv {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-jest-env-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const gitConfigPath = path.join(root, 'gitconfig');
  fs.writeFileSync(gitConfigPath, GIT_CONFIG);

  for (const name of Object.keys(env)) {
    if (shouldScrub(name)) delete env[name];
  }

  env.HOME = home;
  env.USERPROFILE = home;
  env.GIT_CONFIG_GLOBAL = gitConfigPath;
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  env.LANG = 'C';
  env.LC_ALL = 'C';
  env.TZ = 'UTC';
  env.FORCE_COLOR = '0';
  env.NO_COLOR = '1';

  return { root, home, gitConfigPath };
}
