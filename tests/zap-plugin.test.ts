import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SCRIPT = path.join(__dirname, '..', 'src', 'templates', 'plugins', 'zap', '.har', 'stages', 'dast.sh');

/** Runs dast.sh with only the given env (plus PATH), so Docker and the slot are not involved. */
function runDast(env: Record<string, string>) {
  const result = spawnSync('bash', [SCRIPT, '1'], {
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
    encoding: 'utf8',
  });
  let json: { status?: string; error?: string } = {};
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // not a stage result (e.g. the Docker preflight message on stderr)
  }
  return { code: result.status, json, stderr: result.stderr };
}

describe('zap dast stage: scans only the app on this machine', () => {
  it.each([
    'https://staging.example.com',
    'http://10.0.0.5:3000',
    'http://localhost.example.com',
    'http://localhost@example.com/',
    'http://127.0.0.1.nip.io',
  ])('refuses ZAP_TARGET %s before running anything', (target) => {
    const { code, json } = runDast({ ZAP_TARGET: target });
    expect(code).toBe(1);
    expect(json.status).toBe('error');
    expect(json.error).toContain('is not on this machine');
  });

  it.each(['http://localhost:3010', 'http://127.0.0.1:8010/app', 'http://[::1]:3010', 'http://localhost'])(
    'accepts ZAP_TARGET %s',
    (target) => {
      const { json } = runDast({ ZAP_TARGET: target });
      expect(json.error ?? '').not.toContain('is not on this machine');
    },
  );
});

describe('zap dast stage: proxy bind failures', () => {
  // A normal string would need escapes for every `$`. Build those from a marker so
  // the bash script stays literal and eslint does not see a useless escape.
  const DOLLAR = '$';
  const DOCKER_SHIM = `#!/bin/bash
set -u
cmd="${DOLLAR}{1:-}"
shift || true
case "${DOLLAR}cmd" in
  info) exit 0 ;;
  kill)
    name="${DOLLAR}{1:-}"
    if [ -f "${DOLLAR}SHIM_STATE/pid-${DOLLAR}name" ]; then
      kill -9 "${DOLLAR}(cat "${DOLLAR}SHIM_STATE/pid-${DOLLAR}name")" 2>/dev/null || true
    fi
    printf '%s\\n' "${DOLLAR}name" >> "${DOLLAR}SHIM_STATE/kills"
    exit 0
    ;;
  run)
    name="" out="" wrk="" prev=""
    printf '%s\\n' "${DOLLAR}*" >> "${DOLLAR}SHIM_STATE/cmds"
    for arg in "${DOLLAR}@"; do
      if [ "${DOLLAR}prev" = "--name" ]; then name="${DOLLAR}arg"; fi
      if [ "${DOLLAR}prev" = "-t" ]; then target="${DOLLAR}arg"; fi
      if [ "${DOLLAR}prev" = "-v" ]; then
        case "${DOLLAR}arg" in
          *:/zap/zap.out) out="${DOLLAR}{arg%:/zap/zap.out}" ;;
          *:/zap/wrk:rw) wrk="${DOLLAR}{arg%:/zap/wrk:rw}" ;;
          *:/zap/wrk) wrk="${DOLLAR}{arg%:/zap/wrk}" ;;
        esac
      fi
      prev="${DOLLAR}arg"
    done
    printf '%s\\n' "${DOLLAR}${DOLLAR}" > "${DOLLAR}SHIM_STATE/pid-${DOLLAR}name"
    case "${DOLLAR}{ZAP_SHIM_MODE:-ok}" in
      bind)
        printf '%s\\n' 'WARN Failed to start the main proxy: java.net.BindException Address already in use' 'ERROR Terminating ZAP, unable to start the main proxy.' > "${DOLLAR}out"
        exec sleep 30
        ;;
      die)
        printf '%s\\n' 'ERROR Terminating ZAP, out of memory.' > "${DOLLAR}out"
        exec sleep 30
        ;;
      crash)
        exit 3
        ;;
      *)
        printf '{"site":[{"@name":"%s","alerts":[]}]}\\n' "${DOLLAR}target" > "${DOLLAR}wrk/report.json"
        exit 0
        ;;
    esac
    ;;
  *) exit 0 ;;
esac
`;

  function runShimmed(mode: string) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zap-dast-'));
    const shimDir = path.join(root, 'shim');
    const state = path.join(root, 'state');
    fs.mkdirSync(shimDir);
    fs.mkdirSync(path.join(root, 'repo', '.har'), { recursive: true });
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(shimDir, 'docker'), DOCKER_SHIM, { mode: 0o755 });
    fs.writeFileSync(path.join(shimDir, 'curl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const started = Date.now();
    const result = spawnSync('bash', [SCRIPT, '1'], {
      env: {
        PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}`,
        HOME: process.env.HOME ?? '',
        SHIM_STATE: state,
        ZAP_SHIM_MODE: mode,
        ZAP_TARGET: 'http://127.0.0.1:9',
        WORK_DIR: path.join(root, 'work'),
        ENV_FILE: path.join(root, 'env'),
        HAR_HARNESS_DIR: path.join(root, 'repo', '.har'),
      },
      encoding: 'utf8',
      timeout: 15000,
    });
    let json: { status?: string; error?: string } = {};
    try {
      json = JSON.parse(result.stdout);
    } catch {
      // stage result missing
    }
    const cmds = fs.existsSync(path.join(state, 'cmds'))
      ? fs.readFileSync(path.join(state, 'cmds'), 'utf8').split('\n').filter(Boolean)
      : [];
    const kills = fs.existsSync(path.join(state, 'kills'))
      ? fs.readFileSync(path.join(state, 'kills'), 'utf8').split('\n').filter(Boolean)
      : [];
    return { root, ms: Date.now() - started, code: result.status, json, stderr: result.stderr, cmds, kills };
  }

  it('retries a bind failure once and reports it without waiting out the startup timeout', () => {
    const run = runShimmed('bind');
    expect(run.ms).toBeLessThan(8000);
    expect(run.code).toBe(1);
    expect(run.json.status).toBe('error');
    expect(run.json.error).toContain('address already in use');
    expect(run.json.error).toContain('Tried ports');
    expect(run.cmds).toHaveLength(2);
    expect(run.cmds.every((cmd) => /(?:^|\s)-P \d+(?:\s|$)/.test(cmd))).toBe(true);
    expect(run.kills).toHaveLength(2);
    fs.rmSync(run.root, { recursive: true, force: true });
  });

  it('reports any other ZAP startup abort on the first attempt', () => {
    const run = runShimmed('die');
    expect(run.ms).toBeLessThan(8000);
    expect(run.code).toBe(1);
    expect(run.json.status).toBe('error');
    expect(run.json.error).toContain('stopped while starting its proxy');
    expect(run.json.error).toContain('Terminating ZAP');
    expect(run.cmds).toHaveLength(1);
    expect(run.kills).toHaveLength(1);
    fs.rmSync(run.root, { recursive: true, force: true });
  });

  it('keeps a non-startup ZAP error as a single attempt', () => {
    const run = runShimmed('crash');
    expect(run.code).toBe(1);
    expect(run.json.error).toContain('ZAP exited 3');
    expect(run.cmds).toHaveLength(1);
    expect(run.kills).toHaveLength(0);
    fs.rmSync(run.root, { recursive: true, force: true });
  });

  it('passes when the scan finishes and ZAP stays up', () => {
    const run = runShimmed('ok');
    expect(run.code).toBe(0);
    expect(run.json.status).toBe('pass');
    expect(run.cmds).toHaveLength(1);
    expect(run.kills).toHaveLength(0);
    fs.rmSync(run.root, { recursive: true, force: true });
  });
});
