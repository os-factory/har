import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// What verify hands the ingest publisher is under test, not the publisher itself.
jest.mock('../src/core/ingest-publish', () => ({
  ...jest.requireActual('../src/core/ingest-publish'),
  publishFactoryRun: jest.fn(async () => ({ queued: [] })),
  publishSlotRecords: jest.fn(async () => ({ queued: [] })),
}));

let verifyStatus: 'pass' | 'fail' = 'fail';
jest.mock('../src/runtime', () => {
  const actual = jest.requireActual('../src/runtime');
  return {
    ...actual,
    buildVerifyPlan: jest.fn((_repo: string, agentId: number) => ({
      shellCommand:
        "echo '" +
        JSON.stringify({
          status: verifyStatus,
          agent_id: agentId,
          total_ms: 10,
          stages: [{ name: 'unit-tests', pass: verifyStatus === 'pass' }],
        }) +
        "'",
      cwd: process.cwd(),
      env: process.env,
    })),
  };
});

import { runVerification } from '../src/core/run-service';
import { publishFactoryRun } from '../src/core/ingest-publish';
import { getSlotRegistryPath } from '../src/core/slot-registry';
import { findValidation } from '../src/core/validations';

const FIXTURE = path.join(__dirname, 'fixtures/minimal-harness');
const publishMock = publishFactoryRun as jest.MockedFunction<typeof publishFactoryRun>;

function sh(cwd: string, command: string): void {
  execSync(command, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
}

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'har-failed-evidence-'));
  fs.cpSync(path.join(FIXTURE, '.har'), path.join(dir, '.har'), { recursive: true });
  for (const name of ['runs', 'slots', 'work-units', 'work-attempts', 'validation-bindings']) {
    fs.rmSync(path.join(dir, '.har', name), { recursive: true, force: true });
  }
  sh(dir, 'git init -q -b main');
  sh(dir, 'git config user.email har@test.local');
  sh(dir, 'git config user.name har');
  fs.writeFileSync(path.join(dir, 'app.txt'), 'v1\n');
  sh(dir, 'git add -A');
  sh(dir, 'git commit -q -m init');
  const slot = getSlotRegistryPath(dir, 1);
  fs.mkdirSync(path.dirname(slot), { recursive: true });
  fs.writeFileSync(
    slot,
    JSON.stringify({
      version: 1,
      agentId: 1,
      projectName: 'minimal',
      mode: 'root',
      workDir: dir,
      worktreePath: dir,
      branch: 'session-branch',
      createdAt: new Date().toISOString(),
      status: 'active',
    }),
  );
  return dir;
}

describe('verify publishes a failed run with its evidence', () => {
  let dir: string;
  const savedProof = process.env.HAR_FACTORY_PROOF;

  beforeEach(() => {
    process.env.HAR_FACTORY_PROOF = 'off';
    publishMock.mockClear();
    dir = initRepo();
  });

  afterEach(() => {
    if (savedProof === undefined) delete process.env.HAR_FACTORY_PROOF;
    else process.env.HAR_FACTORY_PROOF = savedProof;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['fail', true, true],
    ['pass', true, true],
    ['fail', false, false],
  ] as const)('a %s verify (full: %s) uploads evidence: %s', async (status, full, evidence) => {
    verifyStatus = status;
    await runVerification({ repoPath: dir, agentId: 1, full, capture: true });
    expect(publishMock).toHaveBeenCalledTimes(1);
    expect(publishMock.mock.calls[0][0]).toMatchObject({
      evidence,
      validation: expect.objectContaining({ status }),
    });
  });

  it('publishes a failed verify and the passing re-verify of the same tree as two factory runs', async () => {
    verifyStatus = 'fail';
    const failed = await runVerification({ repoPath: dir, agentId: 1, full: true, capture: true });
    verifyStatus = 'pass';
    const passed = await runVerification({ repoPath: dir, agentId: 1, full: true, capture: true });

    expect(passed.validation!.treeHash).toBe(failed.validation!.treeHash);
    expect(passed.validation!.validationId).not.toBe(failed.validation!.validationId);
    expect(publishMock.mock.calls.map(([input]) => [input.validation.validationId, input.validation.status])).toEqual([
      [failed.validation!.validationId, 'fail'],
      [passed.validation!.validationId, 'pass'],
    ]);
    expect(findValidation(dir, passed.validation!.treeHash)?.validationId).toBe(passed.validation!.validationId);
  });
});
