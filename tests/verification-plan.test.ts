import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { HarnessStageRegistrySchema } from '../src/harness/schema';
import { initHarness, maintainHarness } from '../src/core/harness';
import {
  deriveEcosystemDefaultStages,
  ensureEcosystemVerificationStages,
  findPhantomVerificationStageIds,
  findPlaceholderVerificationStageIds,
  isPlaceholderStage,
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

  function readRegistry(dir: string): { verificationStages: string[]; stages: { id: string; command?: string }[] } {
    return JSON.parse(fs.readFileSync(path.join(dir, '.har', 'stages.json'), 'utf8'));
  }

  it('never adds the placeholder once the plan has a real quick check', () => {
    const dir = makeHarness('none');
    fs.rmSync(path.join(dir, 'package.json'));
    fs.writeFileSync(
      path.join(dir, '.har', 'stages.json'),
      JSON.stringify({
        version: '1',
        agentSlots: { min: 1, max: 3 },
        verificationStages: ['build'],
        stages: [{ id: 'build', kind: 'test', tier: 'quick', command: 'make' }],
      }),
    );

    ensureEcosystemVerificationStages(dir);
    const registry = readRegistry(dir);
    expect(registry.stages.some((s) => s.id === 'typecheck')).toBe(false);
    expect(registry.verificationStages).toEqual(['readiness', 'build']);
  });

  it('registers a failing placeholder only when no quick check exists', () => {
    const dir = makeHarness('none');
    fs.writeFileSync(
      path.join(dir, '.har', 'stages.json'),
      JSON.stringify({ version: '1', agentSlots: { min: 1, max: 3 }, verificationStages: [], stages: [] }),
    );

    expect(ensureEcosystemVerificationStages(dir)).toBe(true);
    const registry = HarnessStageRegistrySchema.parse(readRegistry(dir));
    expect(registry.verificationStages?.[0]).toBe('typecheck');
    expect(findPlaceholderVerificationStageIds(registry)).toEqual(['typecheck']);
  });
});

describe('maintain keeps a removed typecheck stage removed', () => {
  it('neither plain maintain nor --finalize resurrects it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-noeco-'));
    await initHarness({ repoPath: dir, profile: 'cli' });
    const file = path.join(dir, '.har', 'stages.json');
    const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
    registry.stages = registry.stages.filter((s: { id: string }) => s.id !== 'typecheck');
    registry.stages.push({ id: 'make-check', kind: 'test', tier: 'quick', command: 'make check' });
    registry.verificationStages = [
      'make-check',
      ...registry.verificationStages.filter((id: string) => id !== 'typecheck'),
    ];
    fs.writeFileSync(file, JSON.stringify(registry, null, 2));

    await maintainHarness({ repoPath: dir });
    await maintainHarness({ repoPath: dir, finalize: true, summary: 'removed placeholder' });

    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(after.stages.some((s: { id: string }) => s.id === 'typecheck')).toBe(false);
    expect(after.verificationStages[0]).toBe('make-check');
  });
});

describe('placeholder verification stage', () => {
  const placeholder = () => deriveEcosystemDefaultStages('none', os.tmpdir()).stages.find((s) => s.id === 'typecheck')!;

  it('fails with a replace-me message instead of passing', () => {
    const result = spawnSync('bash', ['-c', placeholder().command!], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('har:placeholder');
    expect(result.stderr).toMatch(/Replace the 'typecheck' stage in \.har\/stages\.json/);
  });

  it('detects scaffolded and legacy always-pass placeholders, not real checks', () => {
    expect(isPlaceholderStage(placeholder())).toBe(true);
    const legacy = {
      ...placeholder(),
      command: "echo 'No stock smoke for HARNESS_ECOSYSTEM=none; adapt .har/stages.json for this repo.'",
    };
    expect(isPlaceholderStage(legacy)).toBe(true);
    expect(isPlaceholderStage({ ...placeholder(), command: 'make check' })).toBe(false);
  });

  it('stock fallbacks for a missing tool fail instead of passing', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'har-eco-'));
    const javaCompile = deriveEcosystemDefaultStages('java', empty).stages.find((s) => s.id === 'typecheck')!;
    const result = spawnSync('/bin/bash', ['-c', javaCompile.command!], {
      cwd: empty,
      encoding: 'utf8',
      env: { PATH: '/nonexistent' },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('No Maven/Gradle command found');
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
