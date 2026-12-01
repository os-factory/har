import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyHermeticEnv } from './hermetic-env';

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string): string {
  return execFileSync(cmd, args, { env, cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

describe('hermetic test environment', () => {
  it('is what the jest setup gives every test file', () => {
    expect(process.env.HOME).not.toBe(os.userInfo().homedir);
    expect(os.homedir()).toBe(process.env.HOME);
    expect(process.env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(fs.existsSync(process.env.GIT_CONFIG_GLOBAL!)).toBe(true);
    expect(process.env.GIT_CONFIG_COUNT).toBeUndefined();
    // A child spawned without an explicit env reads the real environment, not jest's copy.
    expect(execFileSync('bash', ['-c', 'echo "$HOME|$GIT_CONFIG_NOSYSTEM"'], { encoding: 'utf8' }).trim()).toBe(
      `${process.env.HOME}|1`,
    );
  });

  describe('against a hostile developer machine', () => {
    let devHome: string;
    let env: NodeJS.ProcessEnv;
    let roots: string[];

    beforeEach(() => {
      devHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'har-dev-home-')));
      fs.writeFileSync(
        path.join(devHome, '.gitconfig'),
        '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = /nonexistent/signer\n[init]\n\tdefaultBranch = trunk\n[core]\n\thooksPath = /nonexistent/hooks\n',
      );
      fs.writeFileSync(path.join(devHome, '.profile'), 'echo "dotfile noise" >&2\n');
      env = {
        PATH: process.env.PATH,
        HOME: devHome,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'user.name',
        GIT_CONFIG_VALUE_0: 'Leaked Dev',
        GIT_DIR: '/nonexistent/.git',
        GIT_INDEX_FILE: '/nonexistent/index',
        HAR_TELEMETRY: 'full',
        HAR_WORKTREE: 'off',
        HARNESS_ECOSYSTEM: 'python',
        HAR_PM2_E2E: '1',
        HAR_TEST_LINE_GATE_OPT_IN: '1',
        AGENT_ID: '3',
        NPM_BIN: '/nonexistent/npm',
        npm_config_prefix: '/',
        LC_MESSAGES: 'fr_FR.UTF-8',
        FORCE_COLOR: '3',
        TZ: 'Pacific/Kiritimati',
      };
      roots = [devHome];
    });

    afterEach(() => {
      for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
    });

    it('commits unsigned, on main, with the test identity and no hooks', () => {
      const hermetic = applyHermeticEnv(env);
      roots.push(hermetic.root);
      const repo = fs.mkdtempSync(path.join(hermetic.root, 'repo-'));

      run('git', ['init', '-q'], env, repo);
      run('git', ['commit', '-q', '--allow-empty', '-m', 'init'], env, repo);

      expect(run('git', ['symbolic-ref', '--short', 'HEAD'], env, repo)).toBe('main');
      expect(run('git', ['log', '-1', '--format=%an <%ae> sig=%G?'], env, repo)).toBe(
        'HAR Test <har-test@example.com> sig=N',
      );
      const config = run('git', ['config', '--list', '--show-origin'], env, repo);
      expect(config).not.toContain('hookspath');
      expect(config).not.toContain(devHome);
    });

    it('drops leaked HAR, slot, npm, locale and colour settings but keeps test opt-ins', () => {
      applyHermeticEnv(env);
      roots.push(path.dirname(env.HOME!));

      for (const name of ['HAR_TELEMETRY', 'HAR_WORKTREE', 'HARNESS_ECOSYSTEM', 'AGENT_ID', 'NPM_BIN', 'npm_config_prefix', 'LC_MESSAGES', 'GIT_DIR', 'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT']) {
        expect(env[name]).toBeUndefined();
      }
      expect(env.HAR_PM2_E2E).toBe('1');
      expect(env.HAR_TEST_LINE_GATE_OPT_IN).toBe('1');
      expect(env).toMatchObject({ LANG: 'C', LC_ALL: 'C', TZ: 'UTC', FORCE_COLOR: '0', NO_COLOR: '1' });
    });

    it('keeps login-shell stages away from the developer dotfiles', () => {
      applyHermeticEnv(env);
      roots.push(path.dirname(env.HOME!));

      const out = spawnSync('bash', ['-lc', 'echo "home=$HOME"'], { env, encoding: 'utf8' });

      expect(out.stdout.trim()).toBe(`home=${env.HOME}`);
      expect(out.stderr).not.toContain('dotfile noise');
    });
  });
});
