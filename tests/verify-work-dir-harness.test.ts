import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';

// What verify hands the ingest publisher is under test, not the publisher itself.
jest.mock('../src/core/ingest-publish', () => ({
  ...jest.requireActual('../src/core/ingest-publish'),
  publishFactoryRun: jest.fn(async () => ({ queued: [] })),
  publishSlotRecords: jest.fn(async () => ({ queued: [] })),
}));

import { scaffoldHarnessBoilerplate } from '../src/harness/generator';
import { createLine } from '../src/harness/line-create';
import { applyLine } from '../src/harness/lines';
import { runStage, runVerification } from '../src/core/run-service';
import { runLineGate } from '../src/core/lines';
import { buildFactoryRunRecords, publishFactoryRun } from '../src/core/ingest-publish';
import { resolveSlotDefinitionRoot, resolveStageDefinitionRoot } from '../src/core/slot-registry';
import { buildVerifyPlan } from '../src/runtime';

// #611: verify, run-stage and the line gate run the harness definition of the
// slot's work dir (its stages.json and stage scripts), and the factory run and
// the Factory Commits proof describe that definition, not the main checkout's.

const FAKE_BIN = path.join(__dirname, 'fixtures', 'factory-commits', 'fake-git-factory');
const publishMock = publishFactoryRun as jest.MockedFunction<typeof publishFactoryRun>;

// Under `har env verify` the test process itself inherits a slot surface.
const SURFACE_VARS = [
  'WORK_DIR',
  'ENV_FILE',
  'AGENT_ID',
  'HAR_AGENT_ID',
  'HAR_HARNESS_DIR',
  'HAR_DEFINITION_DIR',
  'HAR_STAGE_LOG_DIR',
  'HAR_FACTORY_PROOF_BIN',
];
const saved: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

beforeEach(() => {
  for (const name of SURFACE_VARS) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  publishMock.mockClear();
});

afterEach(() => {
  for (const name of SURFACE_VARS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeScript(harnessRoot: string, id: string, body: string): void {
  const file = path.join(harnessRoot, '.har', 'stages', `${id}.sh`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 });
}

function editStages(
  harnessRoot: string,
  edit: (registry: { verificationStages?: string[]; stages: Array<Record<string, unknown>> }) => void,
): void {
  const file = path.join(harnessRoot, '.har', 'stages.json');
  const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(registry);
  fs.writeFileSync(file, JSON.stringify(registry, null, 2) + '\n');
}

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * A committed main checkout whose verify runs `probe` (a script that fails),
 * and a slot worktree whose committed harness fixes `probe` and adds `extra`.
 * `committedHarness: false` leaves `.har/` out of git, so the slot has none.
 */
function makeSlot(options: { committedHarness?: boolean } = {}): { main: string; slot: string } {
  const committedHarness = options.committedHarness ?? true;
  const base = tempDir('har-611-');
  const main = path.join(base, 'main');
  fs.mkdirSync(main);
  fs.writeFileSync(path.join(main, 'package.json'), '{"name":"app","version":"1.0.0"}\n');
  scaffoldHarnessBoilerplate(main, { force: true, profile: 'cli' });
  writeScript(main, 'probe', 'echo "main probe" >&2\nexit 1');
  editStages(main, (registry) => {
    registry.stages = registry.stages.filter((stage) => !['test', 'custom'].includes(String(stage.kind)));
    registry.stages.push({ id: 'probe', kind: 'test', tier: 'quick', script: 'stages/probe.sh', requiresAgentId: false });
    registry.verificationStages = ['probe'];
  });
  fs.appendFileSync(path.join(main, '.har', 'harness.env'), '\nHAR_FACTORY_PROOF=notes\n');
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.email', 'har@test.local');
  git(main, 'config', 'user.name', 'har');
  git(main, 'config', 'commit.gpgsign', 'false');
  if (!committedHarness) fs.writeFileSync(path.join(main, '.gitignore'), '.har/\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'init');

  const slot = path.join(base, 'slot');
  git(main, 'worktree', 'add', '-q', '-b', 'session', slot);
  if (committedHarness) {
    writeScript(slot, 'probe', 'echo "slot probe ran in $PWD"');
    writeScript(slot, 'extra', 'echo "slot extra"');
    editStages(slot, (registry) => {
      registry.stages.push({ id: 'extra', kind: 'test', tier: 'full', script: 'stages/extra.sh', requiresAgentId: false });
      registry.verificationStages = ['probe', 'extra'];
    });
    git(slot, 'add', '-A');
    git(slot, 'commit', '-q', '-m', 'fix the harness in the slot');
  }
  fs.writeFileSync(path.join(slot, '.env.agent.1'), 'AGENT_ID=1\n');

  const slotsDir = path.join(main, '.har', 'slots');
  fs.mkdirSync(slotsDir, { recursive: true });
  fs.writeFileSync(
    path.join(slotsDir, 'agent-1.json'),
    JSON.stringify({
      version: 1,
      agentId: 1,
      projectName: 'app',
      mode: 'worktree',
      workDir: slot,
      worktreePath: slot,
      branch: 'session',
      status: 'active',
      createdAt: new Date().toISOString(),
    }),
  );
  return { main, slot };
}

describe("verify runs the work dir's harness definition (#611)", () => {
  it.each([
    ['the main checkout', 'main'],
    ['the slot work dir', 'slot'],
  ] as const)(
    "from %s: runs the slot's stages, and the factory run and proof describe the slot's stages.json",
    async (_label, from) => {
      const { main, slot } = makeSlot();
      process.env.HAR_FACTORY_PROOF_BIN = FAKE_BIN;

      const result = await runVerification({ repoPath: from === 'main' ? main : slot, agentId: 1, full: true, capture: true });

      expect(result.stderr).toContain(`Stages:   ${path.join(slot, '.har', 'stages.json')}`);
      expect(result.verification?.status).toBe('pass');
      expect(result.verification?.stages.map((stage) => stage.name)).toEqual(['probe', 'extra']);

      const validation = result.validation!;
      expect(validation.stageResults?.map((stage) => [stage.stageId, stage.addedBy])).toEqual([
        ['probe', 'policy'],
        ['extra', 'policy'],
      ]);
      expect(fs.readFileSync(path.join(slot, '.har', 'artifacts', validation.validationId, 'probe.log'), 'utf8')).toBe(
        `slot probe ran in ${slot}\n`,
      );

      // The proof: the slot's stage list and the digest of the slot's stages.json.
      expect(result.proof?.status).toBe('attested');
      const attestation = JSON.parse(
        fs.readFileSync(path.join(slot, '.har', 'validations', `${validation.treeHash}.attestation.json`), 'utf8'),
      );
      const statement = JSON.parse(Buffer.from(attestation.envelope.payload, 'base64').toString('utf8'));
      expect(statement.predicate.policy.required).toEqual(['probe', 'extra']);
      expect(statement.predicate.policy.digest).toEqual({ sha256: sha256(path.join(slot, '.har', 'stages.json')) });
      expect(statement.predicate.policy.digest.sha256).not.toBe(sha256(path.join(main, '.har', 'stages.json')));

      // Kerno gets the same policy digest; state stays in the main checkout.
      const published = publishMock.mock.calls[0][0];
      expect(published.harnessRoot).toBe(main);
      expect(published.definitionRoot).toBe(slot);
      const [factoryRun] = buildFactoryRunRecords(published.validation, published) as Array<{ policy: { digest: string } }>;
      expect(factoryRun.policy.digest).toBe(sha256(path.join(slot, '.har', 'stages.json')));
      expect(fs.readdirSync(path.join(main, '.har', 'runs'), { recursive: true }).length).toBeGreaterThan(0);
      expect(fs.existsSync(path.join(slot, '.har', 'runs'))).toBe(false);
    },
  );

  it("runs the stages with the slot's harness.env, not the main checkout's uncommitted one (BE-4057)", async () => {
    const { main, slot } = makeSlot();
    process.env.HAR_FACTORY_PROOF_BIN = FAKE_BIN;
    fs.appendFileSync(path.join(slot, '.har', 'harness.env'), 'HARNESS_HEALTH_CHECK_PATH=/slot\n');
    fs.appendFileSync(path.join(main, '.har', 'harness.env'), 'HARNESS_HEALTH_CHECK_PATH=/main-uncommitted\n');
    writeScript(slot, 'probe', 'echo "health=$HARNESS_HEALTH_CHECK_PATH"');

    const result = await runVerification({ repoPath: main, agentId: 1, full: true, capture: true });

    const validation = result.validation!;
    expect(fs.readFileSync(path.join(slot, '.har', 'artifacts', validation.validationId, 'probe.log'), 'utf8')).toBe(
      'health=/slot\n',
    );
  });

  it("uses the main checkout's harness.env when the slot's tree has none", async () => {
    const { main, slot } = makeSlot();
    process.env.HAR_FACTORY_PROOF_BIN = FAKE_BIN;
    fs.rmSync(path.join(slot, '.har', 'harness.env'), { force: true });
    fs.appendFileSync(path.join(main, '.har', 'harness.env'), 'HARNESS_HEALTH_CHECK_PATH=/main\n');
    writeScript(slot, 'probe', 'echo "health=$HARNESS_HEALTH_CHECK_PATH"');

    const result = await runVerification({ repoPath: main, agentId: 1, full: true, capture: true });

    const validation = result.validation!;
    expect(fs.readFileSync(path.join(slot, '.har', 'artifacts', validation.validationId, 'probe.log'), 'utf8')).toBe(
      'health=/main\n',
    );
  });

  it("keeps the main checkout's definition when the slot has no .har/ (harness not committed)", async () => {
    const { main, slot } = makeSlot({ committedHarness: false });
    expect(fs.existsSync(path.join(slot, '.har'))).toBe(false);
    expect(resolveStageDefinitionRoot(main, 1)).toBe(main);

    const result = await runVerification({ repoPath: main, agentId: 1, full: true, capture: true });

    expect(result.stderr).toContain(`Stages:   ${path.join(main, '.har', 'stages.json')}`);
    expect(result.verification?.status).toBe('fail');
    expect(result.verification?.stages.map((stage) => stage.name)).toEqual(['probe']);
    expect(publishMock.mock.calls[0][0].definitionRoot).toBe(main);
  });

  it('points HAR_DEFINITION_DIR and the runner at the slot, and HAR_HARNESS_DIR at the main checkout', () => {
    const { main, slot } = makeSlot();
    const plan = buildVerifyPlan(main, 1, ['--full'], {});
    expect(plan.shellCommand).toContain(`export HAR_HARNESS_DIR=${JSON.stringify(path.join(main, '.har'))}`);
    expect(plan.shellCommand).toContain(`export HAR_DEFINITION_DIR=${JSON.stringify(path.join(slot, '.har'))}`);
    expect(resolveSlotDefinitionRoot(slot, main)).toBe(slot);
    expect(resolveSlotDefinitionRoot(undefined, main)).toBe(main);
  });
});

describe('verify runner: HAR_DEFINITION_DIR (#611)', () => {
  const RUNNER = path.join(__dirname, '..', 'src', 'templates', 'runtime', 'verify-runner.mjs');

  it('reads stages.json and team scripts from HAR_DEFINITION_DIR, personal local/ scripts from HAR_HARNESS_DIR', () => {
    const main = tempDir('har-611-runner-main-');
    const slot = tempDir('har-611-runner-slot-');
    const stages = {
      verificationStages: ['team', 'personal'],
      stages: [
        { id: 'team', kind: 'test', tier: 'quick', script: 'stages/team.sh', requiresAgentId: false },
        { id: 'personal', kind: 'test', tier: 'quick', script: 'local/stages/personal.sh', requiresAgentId: false },
      ],
    };
    for (const root of [main, slot]) {
      fs.mkdirSync(path.join(root, '.har', 'local', 'stages'), { recursive: true });
      writeScript(root, 'team', `test "$(basename "$0")" = team.sh && test "$0" = ${JSON.stringify(path.join(slot, '.har', 'stages', 'team.sh'))}`);
    }
    fs.writeFileSync(path.join(main, '.har', 'stages.json'), JSON.stringify({ verificationStages: ['missing'], stages: [] }));
    fs.writeFileSync(path.join(slot, '.har', 'stages.json'), JSON.stringify(stages));
    fs.writeFileSync(path.join(main, '.har', 'local', 'stages', 'personal.sh'), 'echo "personal from main"\n', { mode: 0o755 });

    const res = spawnSync('node', [RUNNER, '--agent', '1', '--full'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HAR_HARNESS_DIR: path.join(main, '.har'),
        HAR_DEFINITION_DIR: path.join(slot, '.har'),
        WORK_DIR: slot,
      },
    });

    expect(res.stderr).not.toContain('missing');
    expect(JSON.parse(res.stdout).stages.map((stage: { name: string; pass: boolean }) => [stage.name, stage.pass])).toEqual([
      ['team', true],
      ['personal', true],
    ]);
  });
});

describe("run-stage and the line gate use the slot's definition (#611)", () => {
  it("run-stage from the main checkout runs the slot's script and finds the slot-only stage", async () => {
    const { main } = makeSlot();

    const probe = await runStage({ repoPath: main, stageId: 'probe', agentId: 1, capture: true });
    expect(probe.status).toBe('pass');
    const extra = await runStage({ repoPath: main, stageId: 'extra', agentId: 1, capture: true });
    expect(extra.status).toBe('pass');
  });

  it("the line gate with --agent reads the slot's line program and stages", async () => {
    const { main, slot } = makeSlot();
    // A line that exists only on the session branch.
    createLine(slot, { id: 'slot-line', title: 'Slot line', stations: ['S1'] });
    applyLine(slot, 'slot-line');
    writeScript(slot, 'slot-line-gate', 'echo "slot gate"');

    const result = await runLineGate({ repoPath: main, lineId: 'slot-line', station: 'S1', agentId: 1 });

    expect(result.pass).toBe(true);
    expect(result.stages.map((stage) => [stage.stageId, stage.status])).toEqual([['slot-line-gate', 'pass']]);
    expect(fs.readdirSync(path.join(main, '.har', 'line-gates'), { recursive: true }).length).toBeGreaterThan(0);
  });
});
