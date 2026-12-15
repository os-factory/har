import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { HarnessStageRegistrySchema } from '../src/harness/schema';
import {
  deriveEcosystemDefaultStages,
  ensureEcosystemVerificationStages,
  findPhantomVerificationStageIds,
  readMakeTargets,
  resolveVerificationPlan,
} from '../src/harness/verification';

const RUNNER = path.join(
  __dirname,
  '..',
  'src',
  'templates',
  'runtime',
  'verify-runner.mjs',
);

function makeRegistry(overrides: Record<string, unknown>) {
  return HarnessStageRegistrySchema.parse({
    version: '1',
    agentSlots: { min: 1, max: 3 },
    stages: [],
    ...overrides,
  });
}

describe('resolveVerificationPlan', () => {
  const registry = makeRegistry({
    verificationStages: ['b', 'a', 'ghost', 'c'],
    stages: [
      { id: 'a', kind: 'test', tier: 'quick', command: 'true' },
      { id: 'b', kind: 'test', tier: 'full', command: 'true' },
      { id: 'c', kind: 'custom', command: 'true' },
      { id: 'verify', kind: 'verify', command: './.har/verify.sh {agentId}' },
    ],
  });

  it('honors verificationStages order and resolves every id', () => {
    const plan = resolveVerificationPlan(registry, { full: true });
    expect(plan.steps.map((s) => s.id)).toEqual(['b', 'a', 'c']);
    expect(plan.phantomIds).toEqual(['ghost']);
  });

  it('quick mode keeps only tier "quick" stages', () => {
    const plan = resolveVerificationPlan(registry, { full: false });
    expect(plan.steps.map((s) => s.id)).toEqual(['a']);
  });

  it('treats non-runnable kinds as phantoms', () => {
    const reg = makeRegistry({
      verificationStages: ['verify'],
      stages: [{ id: 'verify', kind: 'verify', command: './.har/verify.sh {agentId}' }],
    });
    expect(findPhantomVerificationStageIds(reg)).toEqual(['verify']);
  });
});

describe('deriveEcosystemDefaultStages', () => {
  it('derives node stages from package.json scripts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-eco-'));
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { typecheck: 'tsc', test: 'jest' } }),
    );
    const defaults = deriveEcosystemDefaultStages('node', dir);
    const typecheck = defaults.stages.find((s) => s.id === 'typecheck');
    expect(typecheck?.tier).toBe('quick');
    expect(typecheck?.command).toContain('run typecheck');
    const tests = defaults.stages.find((s) => s.id === 'unit-tests');
    expect(tests?.tier).toBe('full');
    expect(tests?.command).toContain('npm} test');
  });

  it('falls back to build smoke when no typecheck script exists', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-eco-'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { build: 'x' } }));
    const defaults = deriveEcosystemDefaultStages('node', dir);
    expect(defaults.stages.find((s) => s.id === 'typecheck')?.command).toContain('run build');
  });

  it('covers the non-node ecosystems as data', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-eco-'));
    expect(
      deriveEcosystemDefaultStages('python', dir).stages.find((s) => s.id === 'typecheck')?.command,
    ).toContain('compileall');
    expect(
      deriveEcosystemDefaultStages('go', dir).stages.find((s) => s.id === 'typecheck')?.command,
    ).toContain('go} build');
    expect(
      deriveEcosystemDefaultStages('rust', dir).stages.find((s) => s.id === 'typecheck')?.command,
    ).toContain('cargo} check');
  });
});

describe('format and lint defaults', () => {
  const repo = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-fmt-'));
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
    return dir;
  };
  const stage = (eco: string, dir: string, id: string) =>
    deriveEcosystemDefaultStages(eco, dir).stages.find((s) => s.id === id);

  it('adds no format or lint stage when the repo declares neither', () => {
    const dir = repo({ 'package.json': JSON.stringify({ scripts: { test: 'x' } }) });
    expect(stage('node', dir, 'format')).toBeUndefined();
    expect(stage('node', dir, 'lint')).toBeUndefined();
    expect(stage('go', dir, 'format')).toBeUndefined();
  });

  it('prefers a check-mode command over a formatter that writes', () => {
    const scripts = { format: 'prettier --write .', lint: 'eslint .' };
    const dir = repo({ 'package.json': JSON.stringify({ scripts }), '.prettierrc.json': '{}' });
    expect(stage('node', dir, 'format')).toMatchObject({ tier: 'quick', command: 'npx --no prettier --check .' });
    expect(stage('node', dir, 'lint')).toMatchObject({ tier: 'full', command: '${NPM_BIN:-npm} run lint' });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { ...scripts, 'format:check': 'x' } }));
    expect(stage('node', dir, 'format')?.command).toBe('${NPM_BIN:-npm} run format:check');
  });

  it('reads make targets, not variables, for format and lint in any ecosystem', () => {
    const makefile = 'RELAY = npx relay\nX := 1\n.PHONY: lint format\nlint fmt-check: deps\n\tgolangci-lint run\nformat:\n\tgofmt -w .\n';
    const dir = repo({ Makefile: makefile });
    expect([...readMakeTargets(dir)].sort()).toEqual(['fmt-check', 'format', 'lint']);
    expect(stage('go', dir, 'format')?.command).toBe('make fmt-check');
    expect(stage('go', dir, 'lint')?.command).toBe('make lint');
    expect(deriveEcosystemDefaultStages('go', dir).order).toEqual(['typecheck', 'format', 'unit-tests', 'lint', 'readiness']);
  });

  it('fails a writing formatter only when it changes tracked files', () => {
    const dir = repo({ Makefile: 'format:\n\techo formatted >> a.txt\n', 'a.txt': 'x\n' });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
    const command = stage('node', dir, 'format')!.command!;
    expect(spawnSync('bash', ['-c', command], { cwd: dir }).status).toBe(1);
    fs.writeFileSync(path.join(dir, 'Makefile'), 'format:\n\ttrue\n');
    expect(spawnSync('bash', ['-c', command], { cwd: dir }).status).toBe(0);
  });
});

describe('ensureEcosystemVerificationStages', () => {
  function makeHarness(ecosystem: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-ensure-'));
    fs.mkdirSync(path.join(dir, '.har'));
    fs.writeFileSync(
      path.join(dir, '.har', 'harness.env'),
      `export HARNESS_PROJECT_NAME=fixture\nexport HARNESS_ECOSYSTEM=${ecosystem}\nexport HARNESS_AGENT_SLOT_MIN=1\nexport HARNESS_AGENT_SLOT_MAX=3\n`,
    );
    fs.mkdirSync(path.join(dir, '.har', 'stages'));
    fs.writeFileSync(path.join(dir, '.har', 'stages', 'readiness.sh'), '#!/usr/bin/env bash\n');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }));
    return dir;
  }

  it('fills missing default stages without clobbering customized ones', () => {
    const dir = makeHarness('node');
    const custom = {
      version: '1',
      agentSlots: { min: 1, max: 3 },
      verificationStages: ['unit-tests', 'browser-e2e'],
      stages: [
        { id: 'unit-tests', kind: 'test', tier: 'full', command: 'my custom test runner' },
        { id: 'browser-e2e', kind: 'test', tier: 'full', script: 'stages/browser-e2e.sh' },
      ],
    };
    fs.writeFileSync(path.join(dir, '.har', 'stages.json'), JSON.stringify(custom, null, 2));

    expect(ensureEcosystemVerificationStages(dir)).toBe(true);
    const registry = JSON.parse(fs.readFileSync(path.join(dir, '.har', 'stages.json'), 'utf8'));

    // customized stage untouched
    expect(registry.stages.find((s: { id: string }) => s.id === 'unit-tests').command).toBe(
      'my custom test runner',
    );
    // missing defaults registered
    expect(registry.stages.some((s: { id: string }) => s.id === 'typecheck')).toBe(true);
    expect(registry.stages.some((s: { id: string }) => s.id === 'readiness')).toBe(true);
    // defaults inserted ahead of extras, existing relative order preserved
    const ids = registry.verificationStages as string[];
    expect(ids.indexOf('typecheck')).toBeLessThan(ids.indexOf('unit-tests'));
    expect(ids.indexOf('unit-tests')).toBeLessThan(ids.indexOf('browser-e2e'));
    // idempotent
    expect(ensureEcosystemVerificationStages(dir)).toBe(false);
  });
});

describe('verify-runner.mjs', () => {
  function runRunner(registry: unknown, args: string[]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-runner-'));
    const harnessDir = path.join(dir, '.har');
    fs.mkdirSync(harnessDir);
    fs.writeFileSync(path.join(harnessDir, 'stages.json'), JSON.stringify(registry, null, 2));
    return spawnSync('node', [RUNNER, ...args], {
      encoding: 'utf8',
      env: { ...process.env, HAR_HARNESS_DIR: harnessDir, WORK_DIR: dir },
    });
  }

  it('records failing output containing quotes without dropping results', () => {
    const registry = {
      verificationStages: ['sq.quote-step', 'never-runs-quick'],
      stages: [
        {
          id: 'sq.quote-step',
          kind: 'test',
          tier: 'quick',
          command: `echo "it's a \\"quoted\\" \`backtick\` failure"; exit 1`,
        },
        { id: 'never-runs-quick', kind: 'test', tier: 'quick', command: 'true' },
      ],
    };
    const res = runRunner(registry, ['--agent', '2']);
    expect(res.status).toBe(1);
    const out = JSON.parse(res.stdout);
    expect(out.status).toBe('fail');
    expect(out.agent_id).toBe(2);
    expect(out.stages).toHaveLength(1); // quick mode stops at first failure
    expect(out.stages[0].name).toBe('sq.quote-step');
    expect(out.stages[0].pass).toBe(false);
    expect(out.stages[0].output).toContain(`it's a "quoted"  failure`);
  });

  it('full mode runs the whole plan in order and passes stage env without eval', () => {
    const registry = {
      verificationStages: ['second', 'first'],
      stages: [
        {
          id: 'second',
          kind: 'test',
          tier: 'full',
          command: 'echo "env=$STEP_ENV agent=$HAR_AGENT_ID"',
          env: { STEP_ENV: `tricky 'value' with spaces` },
        },
        { id: 'first', kind: 'test', tier: 'quick', command: 'true' },
      ],
    };
    const res = runRunner(registry, ['--agent', '1', '--full']);
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.status).toBe('pass');
    expect(out.stages.map((s: { name: string }) => s.name)).toEqual(['second', 'first']);
  });

  it('passes earlier step results to later steps as HAR_VERIFY_RESULTS', () => {
    const registry = {
      verificationStages: ['ok', 'broken', 'summary'],
      stages: [
        { id: 'ok', kind: 'test', tier: 'full', command: 'true' },
        { id: 'broken', kind: 'test', tier: 'full', command: 'exit 3' },
        // Fails on purpose so its output (the env it saw) lands in the record.
        { id: 'summary', kind: 'custom', tier: 'full', command: 'echo "$HAR_VERIFY_RESULTS"; exit 1' },
      ],
    };
    const res = runRunner(registry, ['--agent', '1', '--full']);
    const out = JSON.parse(res.stdout);
    const seen = JSON.parse(out.stages[2].output);
    expect(seen.map((s: { name: string; pass: boolean }) => [s.name, s.pass])).toEqual([
      ['ok', true],
      ['broken', false],
    ]);
    expect(seen[0]).not.toHaveProperty('output');
  });

  it('keeps the tail of failing output, where the failing tests and summary are (#368)', () => {
    const registry = {
      verificationStages: ['noisy'],
      stages: [
        {
          id: 'noisy',
          kind: 'test',
          tier: 'quick',
          command: 'for i in $(seq 1 200); do echo "compile $i"; done; echo "** TEST FAILED **"; exit 1',
        },
      ],
    };
    const res = runRunner(registry, ['--agent', '1']);
    expect(res.status).toBe(1);
    const out = JSON.parse(res.stdout);
    const recorded: string = out.stages[0].output;
    expect(recorded).toContain('** TEST FAILED **');
    expect(recorded).toContain('compile 200');
    expect(recorded).not.toContain('compile 1\n');
    expect(recorded.split('\n')[0]).toBe('… (151 earlier lines omitted)');
    expect(res.stderr).toContain('** TEST FAILED **');
    expect(res.stderr).not.toContain('compile 150\n');
  });

  it('warns about phantom ids and keeps running', () => {
    const registry = {
      verificationStages: ['ghost', 'real'],
      stages: [{ id: 'real', kind: 'test', tier: 'quick', command: 'true' }],
    };
    const res = runRunner(registry, ['--agent', '1']);
    expect(res.status).toBe(0);
    expect(res.stderr).toContain('ghost');
    const out = JSON.parse(res.stdout);
    expect(out.stages.map((s: { name: string }) => s.name)).toEqual(['real']);
  });
});
