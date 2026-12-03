import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import yargs from 'yargs';
import { getSlotRegistryPath } from '../src/core/slot-registry';

// `har env launch` against a running 1.x Mission Control (#644): launch says
// exactly what to run and never replaces the container itself. Mission Control
// is a stub HTTP server on a random loopback port, and `docker` a stub that
// only logs, so the real har-control container and port 3847 are never reached.

let mockHome = '';
jest.mock('os', () => {
  const actual = jest.requireActual('os');
  return { ...actual, homedir: jest.fn(() => mockHome || actual.homedir()) };
});

const finishCommand = jest.fn(async (_code: number) => undefined);
jest.mock('../src/cli/finish-command', () => ({
  finishCommand: (code: number) => finishCommand(code),
}));

// Stub the runtime pipeline: a launch only has to leave an active slot.
jest.mock('../src/runtime', () => {
  const actual = jest.requireActual('../src/runtime');
  return {
    ...actual,
    launchSession: jest.fn(async (options: { repoPath: string; agentId: number }) => {
      const file = getSlotRegistryPath(options.repoPath, options.agentId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          agentId: options.agentId,
          projectName: 'minimal',
          mode: 'root',
          workDir: options.repoPath,
          createdAt: new Date().toISOString(),
          status: 'active',
        }),
      );
      return { code: 0, workDir: options.repoPath };
    }),
  };
});

// No git-factory install from a test.
jest.mock('../src/core/proof', () => ({
  ...jest.requireActual('../src/core/proof'),
  ensureFactoryProof: jest.fn(() => ({ status: 'skipped', reason: 'test' })),
}));

import { envCommand } from '../src/cli/commands/env';
import { outdatedControlWarning, probeControlIngestV2 } from '../src/core/telemetry-ensure';

const FIXTURE = path.join(__dirname, 'fixtures/minimal-harness');

const ENV_KEYS = [
  'HOME',
  'PATH',
  'NODE_ENV',
  'HAR_TELEMETRY',
  'HAR_TELEMETRY_CONFIG_PATH',
  'HAR_AGENT_SETTINGS_HOME',
  'HAR_AGENT_HOME',
  'HAR_DESTINATIONS_DIR',
  'HAR_INGEST_QUEUE_DIR',
  'HAR_CONTROL_DISABLED',
  'HAR_CONTROL_API_URL',
  'HAR_CONTROL_IMAGE',
  'HAR_CONTROL_IMAGE_TAG',
] as const;

type ControlVersion = '1.x' | '2.0';

let home: string;
let server: http.Server;
let apiUrl: string;
let controlVersion: ControlVersion;
const requests: string[] = [];
const saved: Record<string, string | undefined> = {};
const dockerLog = () => path.join(home, 'docker-calls.log');

/** Mission Control as seen over HTTP: 1.x has /api/health but no ingest v2 routes. */
function startStubControl(): Promise<void> {
  server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      return;
    }
    if (req.url === '/api/v2/capabilities' && controlVersion === '2.0') {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ contract: 'ingest-v2', recordTypes: [], proofs: true, evidence: true, signals: [] }));
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
}

/** node, git and sh, plus a docker that only logs: nothing reaches the real Docker. */
function minimalPath(): string {
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  for (const name of ['git', 'sh', 'bash']) {
    const found = (saved.PATH ?? '')
      .split(path.delimiter)
      .map((dir) => path.join(dir, name))
      .find((p) => fs.existsSync(p));
    if (found) fs.symlinkSync(found, path.join(bin, name));
  }
  fs.writeFileSync(
    path.join(bin, 'docker'),
    `#!/bin/sh\necho "docker $*" >> '${dockerLog()}'\nexit 1\n`,
    { mode: 0o755 },
  );
  return bin;
}

function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(home, 'repo-'));
  fs.cpSync(path.join(FIXTURE, '.har'), path.join(repo, '.har'), { recursive: true });
  for (const dir of ['runs', 'slots', 'work-units', 'work-attempts', 'validation-bindings']) {
    fs.rmSync(path.join(repo, '.har', dir), { recursive: true, force: true });
  }
  return repo;
}

// eslint-disable-next-line no-control-regex
const strip = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, '');

async function launch(repo: string): Promise<string[]> {
  const lines: string[] = [];
  const capture = (...parts: unknown[]) => {
    lines.push(...strip(parts.map(String).join(' ')).split('\n'));
  };
  const spies = [
    jest.spyOn(console, 'log').mockImplementation(capture),
    jest.spyOn(console, 'error').mockImplementation(capture),
    jest.spyOn(console, 'warn').mockImplementation(capture),
  ];
  try {
    await yargs(['env', 'launch', '1', '--repo', repo])
      .command(envCommand)
      .parseAsync();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return lines;
}

const REAL_HOME = jest.requireActual<typeof os>('os').userInfo().homedir;
const REAL_FILES = ['.claude/settings.json', '.codex/hooks.json', '.cursor/hooks.json', '.har/telemetry.json'].map(
  (relative) => path.join(REAL_HOME, relative),
);
const fingerprint = () => REAL_FILES.map((file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null));
const realBefore = fingerprint();

beforeAll(startStubControl);

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  expect(fingerprint()).toEqual(realBefore);
});

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'har-outdated-control-'));
  mockHome = home;
  expect(os.homedir()).toBe(home);
  process.env.HOME = home;
  process.env.PATH = minimalPath();
  // Launch only ensures Mission Control outside NODE_ENV=test.
  process.env.NODE_ENV = 'cli-test';
  process.env.HAR_TELEMETRY = 'usage';
  process.env.HAR_TELEMETRY_CONFIG_PATH = path.join(home, '.har', 'telemetry.json');
  process.env.HAR_AGENT_SETTINGS_HOME = path.join(home, '.har', 'agent-settings');
  process.env.HAR_AGENT_HOME = home;
  process.env.HAR_DESTINATIONS_DIR = path.join(home, '.har', 'destinations');
  process.env.HAR_INGEST_QUEUE_DIR = path.join(home, '.har', 'queue');
  process.env.HAR_CONTROL_DISABLED = 'false';
  process.env.HAR_CONTROL_API_URL = apiUrl;
  delete process.env.HAR_CONTROL_IMAGE;
  delete process.env.HAR_CONTROL_IMAGE_TAG;
  requests.length = 0;
  process.exitCode = undefined;
});

afterEach(() => {
  mockHome = '';
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  process.exitCode = undefined;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('har env launch with a running 1.x Mission Control', () => {
  it('says exactly what to run, once, and never touches the container', async () => {
    controlVersion = '1.x';
    const output = await launch(makeRepo());

    expect(finishCommand).toHaveBeenCalledWith(0);
    const warning = outdatedControlWarning(apiUrl);
    expect(output.filter((line) => line.includes(warning))).toHaveLength(1);
    expect(warning).toContain(`Mission Control at ${apiUrl} runs a 1.x version`);
    expect(warning).toContain('Run: har control up');
    expect(warning).toMatch(/theosfactory\/har-control:\d+\.\d+\.\d+/);
    expect(requests).toContain('GET /api/v2/capabilities');
    // Reported, not replaced: no pull, no rm -f, no run.
    expect(fs.existsSync(dockerLog())).toBe(false);
  }, 30_000);

  it('says nothing about upgrading a Mission Control that takes ingest v2', async () => {
    controlVersion = '2.0';
    const output = await launch(makeRepo());

    expect(finishCommand).toHaveBeenCalledWith(0);
    expect(output.some((line) => line.includes('runs a 1.x version'))).toBe(false);
    expect(output.some((line) => line.includes(`Mission Control reachable at ${apiUrl}`))).toBe(true);
    expect(fs.existsSync(dockerLog())).toBe(false);
  }, 30_000);
});

describe('probeControlIngestV2', () => {
  it('reads a 404 as 1.x, a 2xx as v2, and an unreachable receiver as unknown', async () => {
    controlVersion = '1.x';
    await expect(probeControlIngestV2(apiUrl)).resolves.toBe('v1');
    controlVersion = '2.0';
    await expect(probeControlIngestV2(apiUrl)).resolves.toBe('v2');
    await expect(probeControlIngestV2('http://127.0.0.1:9', 500)).resolves.toBe('unknown');
  });
});
