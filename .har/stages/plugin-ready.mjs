#!/usr/bin/env node
// plugin-ready: the four stations a HAR plugin must pass before it ships.
//   static    files, scripts, contract, harness.env settings, registration in HAR tests and docs, built dist
//   install   onboarding detection, add-plugin result, verify line, re-install refused
//   behaviour every sample case in a real slot through `har env run-stage`
//   verify    `har env verify` passes on the clean sample and fails on the bad one
//
// Inputs (env): PLUGIN=<id> for a bundled plugin, or PLUGIN_PATH=<dir> for a plugin
//   outside HAR (path, npm or git, such as one made from os-factory/har-plugin);
//   HAR_SRC=<HAR checkout, built> (default: this repo);
//   PLUGIN_READY_SLOT=<slot> for the fixture slots (default 5, or the profile's
//   highest slot when 5 is outside agentSlots). Slot 1 is the one most likely
//   held by another repo on a dev machine, and HAR guards slots across repos.
// Samples: tests/fixtures/plugin-samples/<id>/sample.json and .../fixture/, or
//   <dir>/samples/sample.json and <dir>/samples/fixture/ for PLUGIN_PATH.
// Run with scripts/plugin-ready.sh <id> or scripts/plugin-ready.sh --path <dir>.
// Prints one JSON result to stdout, progress to stderr; exit 0 only when every check passes.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const station = process.argv[2];
// A plugin outside HAR skips the checks that only make sense in the HAR repo (its docs
// page, HAR's test suites, dist), and its settings are checked by har env doctor on the
// installed fixture instead of against HAR's sources.
const PLUGIN_PATH = process.env.PLUGIN_PATH ? path.resolve(process.env.PLUGIN_PATH) : null;
let PLUGIN = process.env.PLUGIN;
const ROOT = path.resolve(process.env.HAR_HARNESS_DIR || path.join(import.meta.dirname, '..'), '..');
const HAR_SRC = path.resolve((process.env.HAR_SRC || ROOT).replace(/^~(?=\/)/, process.env.HOME));
let SLOT = String(process.env.PLUGIN_READY_SLOT || 5);

// A cli profile only allows slots 1 to 3, so the default slot 5 cannot launch
// there. Stay inside the fixture's agentSlots. An explicit PLUGIN_READY_SLOT
// that is already inside the range is kept.
function useFixtureSlot(fixture) {
  const requested = Number(process.env.PLUGIN_READY_SLOT || 5);
  let slot = Number.isInteger(requested) && requested > 0 ? requested : 5;
  try {
    const registry = JSON.parse(fs.readFileSync(path.join(fixture, '.har/stages.json'), 'utf8'));
    const min = registry.agentSlots?.min;
    const max = registry.agentSlots?.max;
    if (Number.isInteger(min) && slot < min) slot = min;
    if (Number.isInteger(max) && slot > max) slot = max;
  } catch {
    /* launch reports a missing harness */
  }
  if (String(slot) !== String(requested)) log(`slot ${requested} is outside this profile's agentSlots; using ${slot}`);
  SLOT = String(slot);
}
const started = Date.now();
const checks = [];
const log = (msg) => process.stderr.write(`==> [plugin-ready ${station} ${PLUGIN || '?'}] ${msg}\n`);
const check = (name, ok, detail) => {
  checks.push({ name, ok: Boolean(ok), detail: detail || undefined });
  log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? `: ${detail}` : ''}`);
  return Boolean(ok);
};
const finish = (error) => {
  const status = error ? 'error' : checks.every((c) => c.ok) ? 'pass' : 'fail';
  const out = { status, stageId: `plugin-${station}`, kind: 'test', plugin: PLUGIN, har_src: HAR_SRC,
    total_ms: Date.now() - started, failed: checks.filter((c) => !c.ok).map((c) => c.name), checks, error };
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  process.exit(status === 'pass' ? 0 : 1);
};

function parseJsonFile(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
if (PLUGIN_PATH) {
  const file = path.join(PLUGIN_PATH, 'template.manifest.json');
  if (!fs.existsSync(file)) finish(`No template.manifest.json in ${PLUGIN_PATH}`);
  PLUGIN = parseJsonFile(file)?.id;
  if (!PLUGIN) finish(`${file} has no id`);
}
if (!PLUGIN) finish('Set PLUGIN=<plugin id> or PLUGIN_PATH=<dir>, or run scripts/plugin-ready.sh <plugin id>|--path <dir>');
const BUNDLE = PLUGIN_PATH || path.join(HAR_SRC, 'src/templates/plugins', PLUGIN);
const SAMPLES = PLUGIN_PATH ? path.join(PLUGIN_PATH, 'samples') : path.join(HAR_SRC, 'tests/fixtures/plugin-samples', PLUGIN);
const SAMPLE_JSON = PLUGIN_PATH ? path.join(SAMPLES, 'sample.json') : `tests/fixtures/plugin-samples/${PLUGIN}/sample.json`;
// What add-plugin installs: the bundled id, or the plugin's folder.
const INSTALL_SPEC = PLUGIN_PATH || PLUGIN;
const ART = path.join(ROOT, '.har/artifacts/plugin-ready', PLUGIN, station);
if (!fs.existsSync(path.join(BUNDLE, 'template.manifest.json'))) finish(`No plugin bundle at ${BUNDLE}`);
if (!fs.existsSync(path.join(HAR_SRC, 'dist/index.js'))) finish(`HAR is not built in ${HAR_SRC}: run npm run build`);
const manifest = JSON.parse(fs.readFileSync(path.join(BUNDLE, 'template.manifest.json'), 'utf8'));
const stages = manifest.stages || [{ ...manifest.stage, id: manifest.stageId || manifest.stage?.id }];
const sample = fs.existsSync(path.join(SAMPLES, 'sample.json'))
  ? JSON.parse(fs.readFileSync(path.join(SAMPLES, 'sample.json'), 'utf8')) : null;
fs.rmSync(ART, { recursive: true, force: true });
fs.mkdirSync(ART, { recursive: true });

// sample.json is hand-written: reject unknown keys and wrong types, or a typo such as
// "exits" would silently make a case check less than its author meant.
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function sampleProblems(s) {
  if (s === null) return [];
  if (!isObj(s)) return ['sample.json must be an object'];
  const p = [];
  for (const k of Object.keys(s)) if (!['profile', 'cases'].includes(k)) p.push(`unknown key "${k}"`);
  if (s.profile !== undefined && typeof s.profile !== 'string') p.push('profile must be a string');
  if (!Array.isArray(s.cases) || !s.cases.length) return [...p, 'cases must be a non-empty array'];
  const names = new Set();
  s.cases.forEach((c, i) => {
    const at = `cases[${i}]${typeof c?.name === 'string' ? ` "${c.name}"` : ''}`;
    if (!isObj(c)) { p.push(`${at} must be an object`); return; }
    for (const k of Object.keys(c)) {
      if (!['kind', 'name', 'setup', 'cleanup', 'env', 'run', 'stage', 'expect'].includes(k)) p.push(`${at}: unknown key "${k}"`);
    }
    if (!['pass', 'fail', 'tool-missing'].includes(c.kind)) p.push(`${at}: kind must be pass, fail or tool-missing`);
    if (typeof c.name !== 'string' || !c.name) p.push(`${at}: name must be a non-empty string`);
    else if (names.has(c.name)) p.push(`${at}: duplicate name`);
    else names.add(c.name);
    for (const k of ['setup', 'cleanup', 'stage']) if (c[k] !== undefined && typeof c[k] !== 'string') p.push(`${at}: ${k} must be a string`);
    if (typeof c.stage === 'string' && !stages.some((st) => st.id === c.stage)) p.push(`${at}: stage "${c.stage}" is not a stage of ${PLUGIN}`);
    if (c.run !== undefined && c.run !== 'direct') p.push(`${at}: run must be "direct" or absent`);
    if (c.env !== undefined && (!isObj(c.env) || Object.values(c.env).some((v) => typeof v !== 'string'))) p.push(`${at}: env must map names to strings`);
    const e = c.expect;
    if (!isObj(e)) { p.push(`${at}: expect must be an object`); return; }
    for (const k of Object.keys(e)) if (!['exit', 'status', 'match'].includes(k)) p.push(`${at}: unknown expect key "${k}"`);
    if (e.exit !== undefined && !Number.isInteger(e.exit)) p.push(`${at}: expect.exit must be an integer`);
    if (e.status !== undefined && (typeof e.status !== 'string' || !e.status)) p.push(`${at}: expect.status must be a string`);
    if (!Array.isArray(e.match) || !e.match.length) p.push(`${at}: expect.match must list at least one regex (assert the reason, not only the exit code)`);
    else for (const m of e.match) {
      try { new RegExp(m); } catch { p.push(`${at}: expect.match has an invalid regex /${m}/`); }
    }
  });
  return p;
}
const badSample = sampleProblems(sample);
if (badSample.length && station !== 'static') finish(`${SAMPLE_JSON}: ${badSample.join('; ')}`);

// Commands run in a fixture repo must not see this repo's own stage env, and must not
// touch the developer's HAR settings: onboarding and launch write telemetry, agent hooks
// and the Kerno repository list. HOME stays real so scanner caches and tools are found.
const HAR_STATE = path.join(ART, '.har-state');
const sandboxed = {
  HAR_TELEMETRY_CONFIG_PATH: path.join(HAR_STATE, 'telemetry.json'),
  HAR_OTEL_HOOKS_HOME: path.join(HAR_STATE, 'otel-hooks'),
  HAR_AGENT_SETTINGS_HOME: path.join(HAR_STATE, 'agent-settings'),
  HAR_AGENT_HOME: path.join(HAR_STATE, 'agent-home'),
  HAR_DESTINATIONS_DIR: path.join(HAR_STATE, 'destinations'),
  HAR_ERROR_REPORTING_CONFIG_PATH: path.join(HAR_STATE, 'error-reporting.json'),
  HAR_PORTAL_TARGETS_PATH: path.join(HAR_STATE, 'portal-targets.json'),
  HAR_CREDENTIALS_PATH: path.join(HAR_STATE, 'credentials.json'),
  HAR_KERNO_ORGS_PATH: path.join(HAR_STATE, 'kerno-orgs.json'),
  HAR_PREFERENCES_PATH: path.join(HAR_STATE, 'preferences.json'),
  HAR_CONTROL_REGISTRY_PATH: path.join(HAR_STATE, 'repos.json'),
  HAR_CONTROL_SYNC_SELECTION_PATH: path.join(HAR_STATE, 'sync-selection.json'),
  HAR_CONTROL_SYNC_NOTICE_PATH: path.join(HAR_STATE, 'sync-notice.json'),
  HAR_SESSIONS_DIR: path.join(HAR_STATE, 'sessions'),
  HAR_FACTORY_PROOF_HOME: path.join(HAR_STATE, 'factory-proof'),
  HAR_INGEST_QUEUE_DIR: path.join(HAR_STATE, 'queue'),
  HAR_TELEMETRY_SPOOL_DIR: path.join(HAR_STATE, 'spool'),
};
const cleanEnv = (extra = {}) => {
  const env = { ...process.env };
  for (const k of ['WORK_DIR', 'ENV_FILE', 'AGENT_ID', 'HAR_HARNESS_DIR', 'PLUGIN', 'PLUGIN_PATH', 'HAR_TELEMETRY', 'HAR_PORTAL_TOKEN']) delete env[k];
  return { ...env, ...sandboxed, ...extra };
};
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 15 * 60_000, ...opts, env: cleanEnv(opts.env) });
  return { code: r.status ?? 1, out: r.stdout || '', err: (r.stderr || '') + (r.error ? String(r.error) : '') };
};
// A slot change in a fixture would otherwise sync it to the developer's Mission Control,
// and may recreate that shared container. Only for har: HAR's own tests need it unset.
const har = (args, cwd, env) => run('node', [path.join(HAR_SRC, 'dist/index.js'), ...args],
  { cwd, env: { HAR_CONTROL_DISABLED: 'true', ...env } });
const sh = (script, cwd, env) => run('bash', ['-c', script], { cwd, env });
// HAR's --json commands and stage scripts print one JSON document on stdout: anything
// else there is itself a failure, so do not dig a document out of surrounding text.
const parseJson = (text) => { try { return JSON.parse(text); } catch { return null; } };
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);

// The HARNESS_* names the files mention, less those a stage script assigns itself
// (HARNESS_DIR=...): those are local variables, not settings.
function mentionedSettings(files) {
  const texts = files.map((f) => fs.readFileSync(f, 'utf8'));
  const assigned = new Set(texts.flatMap((t, i) => files[i].endsWith('.sh')
    ? [...t.matchAll(/^\s*(HARNESS_[A-Z0-9_]+)=/gm)].map((m) => m[1]) : []));
  return [...new Set(texts.flatMap((t) => t.match(/\bHARNESS_[A-Z0-9_]*[A-Z0-9]\b/g) || []))].filter((k) => !assigned.has(k));
}

// A fresh git repo from the sample fixture, harnessed with init + add-plugin, or with onboard.
function makeFixture(name, { onboard = false, prepare } = {}) {
  // The folder names the HAR project, so its containers: keep it from matching a real one.
  const dir = path.join(ART, `plugin-ready-${PLUGIN}-${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  if (fs.existsSync(path.join(SAMPLES, 'fixture'))) fs.cpSync(path.join(SAMPLES, 'fixture'), dir, { recursive: true });
  else fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${PLUGIN} fixture\n`, { flag: 'a' });
  sh('git init -q -b main && git add -A && git commit -qm fixture', dir);
  const profile = sample?.profile || 'default';
  const steps = onboard
    ? [['onboard', '--yes', '--skip-guide', '--profile', profile, '--telemetry', 'off', '--no-control',
        '--no-kerno-trajectory', '--no-agents', '--commit-gate', 'off', '--proofs', 'off', '--error-reporting', 'off', '--no-cursor-rule']]
    : [['env', 'init', '--profile', profile, '--yes', '--no-cursor-rule'], ['env', 'add-plugin', INSTALL_SPEC]];
  let logText = '';
  for (const args of steps) {
    const r = har(args, dir);
    logText += `$ har ${args.join(' ')}\n${r.out}${r.err}\n`;
    if (r.code !== 0) { fs.writeFileSync(path.join(ART, `${name}.log`), logText); return { dir, ok: false, log: logText }; }
  }
  fs.writeFileSync(path.join(ART, `${name}.log`), logText);
  // The fixture slot (5 by default) can be above what the profile allows: the cli
  // profile stops at 3. The fixture is throwaway, so raise its limit.
  const stagesFile = path.join(dir, '.har/stages.json');
  const stages = parseJsonFile(stagesFile);
  if (stages?.agentSlots && Number(stages.agentSlots.max) < Number(SLOT)) {
    stages.agentSlots.max = Number(SLOT);
    fs.writeFileSync(stagesFile, `${JSON.stringify(stages, null, 2)}\n`);
  }
  if (prepare) prepare(dir);
  sh('git add -A && git commit -qm har', dir);
  return { dir, ok: true, log: logText };
}

// A failed command's detail: its first error line, then its last lines. The tail
// alone is often a stack trace without the message.
function failDetail(text, n = 400) {
  const first = text.split('\n').find((l) => /error|✗|fail/i.test(l));
  const tail = text.slice(-n);
  return first && !tail.includes(first) ? `${first.slice(0, 200)}\n…\n${tail}` : tail;
}

// Launch SLOT in a fixture, run fn(workDir), always tear the slot down.
function withSlot(fixture, fn) {
  useFixtureSlot(fixture);
  const launch = har(['env', 'launch', SLOT], fixture);
  fs.writeFileSync(path.join(ART, 'launch.log'), launch.out + launch.err);
  if (!check(`slot ${SLOT} launches`, launch.code === 0, failDetail(launch.out + launch.err))) return;
  try {
    const status = har(['env', 'status', '--json'], fixture);
    const workDir = parseJson(status.out)?.slots?.find((s) => String(s.agentId) === SLOT)?.workDir;
    if (check('slot work dir found', workDir && fs.existsSync(workDir), workDir || status.out.slice(0, 300))) fn(workDir);
  } finally {
    // A slot left running keeps its processes and blocks the next run's launch.
    const down = har(['env', 'teardown', SLOT], fixture);
    check(`slot ${SLOT} tears down`, down.code === 0, (down.out + down.err).slice(-400));
    const stop = har(['env', 'stop-services', '--volumes'], fixture);
    check('the shared services stop', stop.code === 0, (stop.out + stop.err).slice(-400));
  }
}

const SHIM = path.join(ART, 'shim');
function applyCase(c, workDir, fixture) {
  sh('git reset -q --hard && git clean -qfd', workDir);
  fs.rmSync(SHIM, { recursive: true, force: true });
  fs.mkdirSync(SHIM, { recursive: true });
  if (!c.setup) return true;
  const r = sh(c.setup, workDir, { F: fixture, W: workDir, SHIM });
  return check(`${c.name}: setup`, r.code === 0, r.err.slice(-300));
}
function cleanupCase(c, workDir, fixture) {
  if (c.cleanup) sh(c.cleanup, workDir, { F: fixture, W: workDir, SHIM });
  sh('git reset -q --hard && git clean -qfd', workDir);
}

// Case env values and expect.match may name ${SLOT}, ${WORK_DIR} (the slot work dir) and the slot's own env (${API_PORT},
// ${FE_PORT}, ...), so a case does not hard-code one slot's ports.
function slotVars(workDir) {
  const vars = { SLOT, WORK_DIR: workDir };
  const file = path.join(workDir, `.env.agent.${SLOT}`);
  if (!fs.existsSync(file)) return vars;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_]\w*)=(.*)$/);
    if (m) vars[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return vars;
}
const expand = (text, vars) => text.replace(/\$\{(\w+)\}/g, (all, k) => vars[k] ?? all);

// Run the plugin's stage the way HAR does, or directly with a bare PATH (tool-missing cases).
function runStage(c, stageId, workDir, fixture) {
  const vars = slotVars(workDir);
  const env = Object.fromEntries(Object.entries(c.env || {}).map(([k, v]) => [k, expand(v, vars)]));
  if (c.run !== 'direct') return har(['env', 'run-stage', SLOT, stageId], fixture, env);
  const stage = stages.find((s) => s.id === stageId);
  const bare = [SHIM, '/usr/bin', '/bin', path.dirname(process.execPath)].join(':');
  return run('bash', [path.join(fixture, '.har', stage.script), SLOT], {
    cwd: fixture,
    env: { ...env, PATH: bare, AGENT_ID: SLOT, WORK_DIR: workDir, ENV_FILE: path.join(workDir, `.env.agent.${SLOT}`), HAR_HARNESS_DIR: path.join(fixture, '.har') },
  });
}

const stations = {
  static() {
    // A plugin's own repo also holds its README, samples, CI and package files: check what it installs.
    const files = PLUGIN_PATH
      ? [...new Set(['template.manifest.json', ...[...(manifest.files || []), ...(manifest.optionalFiles || [])].map((f) => f.src)])]
        .map((rel) => path.join(BUNDLE, rel)).filter((f) => fs.existsSync(f))
      : walk(BUNDLE);
    for (const f of [...(manifest.files || []), ...(manifest.optionalFiles || [])]) {
      check(`bundle has ${f.src}`, fs.existsSync(path.join(BUNDLE, f.src)));
      if (f.executable) check(`${f.src} is executable`, (fs.statSync(path.join(BUNDLE, f.src)).mode & 0o111) !== 0);
    }
    for (const s of stages) {
      check(`stage ${s.id} has a script in files[]`, (manifest.files || []).some((f) => f.dest === `.har/${s.script}`), s.script);
      check(`stage ${s.id} declares a tier`, ['quick', 'full'].includes(s.tier), s.tier);
    }
    for (const f of files.filter((f) => f.endsWith('.sh'))) {
      const rel = path.relative(BUNDLE, f);
      const text = fs.readFileSync(f, 'utf8');
      check(`${rel} parses (bash -n)`, run('bash', ['-n', f]).code === 0);
      const bad = text.match(/\b(mapfile|readarray)\b|declare -A|date \+%s%3N|\$\{\w+(,,|\^\^)\}/);
      check(`${rel} runs on macOS bash 3.2`, !bad, bad?.[0]);
      check(`${rel} uses the 1.0 stage env`, !/agent-slot\.sh/.test(text) && /WORK_DIR/.test(text));
    }
    const dashed = files.filter((f) => /\.(md|json|ya?ml)$/.test(f) && fs.readFileSync(f, 'utf8').includes('—'));
    check('no em dashes in user-facing files', !dashed.length, dashed.map((f) => path.relative(BUNDLE, f)).join(', '));
    // Every HARNESS_* setting the plugin mentions must pass the harness.env check that gates har env launch:
    // a HAR key, or one a bundled plugin declares in its manifest's settings (#780).
    if (!PLUGIN_PATH) {
      const settings = mentionedSettings(files);
      const probe = run('npx', ['tsx', '-e', `import { validateHarnessEnv } from './packages/schemas/src/harness-env.ts';
        import { bundledPluginEnvSettings } from './src/harness/plugin-settings.ts';
        const declared = bundledPluginEnvSettings().map((s) => (typeof s === 'string' ? s : s.key));
        const values = Object.fromEntries(${JSON.stringify(settings)}.map((k) => [k, '']));
        const { issues } = validateHarnessEnv(values, declared);
        console.log(JSON.stringify(issues.filter((i) => i.message.startsWith('Unknown key')).map((i) => i.key)));`], { cwd: HAR_SRC });
      const unknown = parseJson(probe.out.trim());
      check('har env launch accepts every HARNESS_* setting it documents', Array.isArray(unknown) && !unknown.length,
        !Array.isArray(unknown) ? (probe.err || probe.out).slice(-300) : unknown.length ? `missing from the settings in ${PLUGIN}'s template.manifest.json: ${unknown.join(', ')}` : '');

      const read = (rel) => (fs.existsSync(path.join(HAR_SRC, rel)) ? fs.readFileSync(path.join(HAR_SRC, rel), 'utf8') : '');
      // The tests cover every plugin on disk and the docs give each its own page, so a plugin edits
      // no shared test, schema or docs file (#780).
      const page = `docs/src/content/docs/docs/guides/plugins/${PLUGIN}.md`;
      check(`has its docs page ${page}`, read(page).includes(`add-plugin ${PLUGIN}`));
      const built = path.join(HAR_SRC, 'dist/templates/plugins', PLUGIN);
      const stale = fs.existsSync(built) ? files.filter((f) => {
        const b = path.join(built, path.relative(BUNDLE, f));
        return !fs.existsSync(b) || !fs.readFileSync(b).equals(fs.readFileSync(f));
      }) : files;
      check('dist is built from the current source', !stale.length, stale.length ? 'run npm run build in HAR_SRC' : '');

      const jest = run('npx', ['jest', 'tests/plugin-bundles.test.ts', 'tests/plugins.test.ts', 'tests/plugin-contract.test.ts', 'tests/plugin-detect.test.ts',
        'tests/onboarding.test.ts', 'tests/verify-shell-timing.test.ts'], { cwd: HAR_SRC });
      fs.writeFileSync(path.join(ART, 'jest.log'), jest.out + jest.err);
      check('HAR plugin test suites pass', jest.code === 0, (jest.err.match(/Tests:.*$/m) || [''])[0]);
      const drift = run('node', ['check-drift.mjs'], { cwd: path.join(HAR_SRC, 'docs') });
      check('docs drift check passes', drift.code === 0, (drift.out + drift.err).trim().split('\n').pop());
    }

    check('sample.json is well-formed', !badSample.length, badSample.join('; '));
    const kinds = new Set((sample?.cases || []).map((c) => c.kind));
    for (const kind of ['pass', 'fail', 'tool-missing']) check(`sample has a ${kind} case`, kinds.has(kind), SAMPLE_JSON);
    if (PLUGIN_PATH) log('outside HAR: HAR docs, test suite and dist checks skipped; settings are checked at install (har env doctor)');
  },

  install() {
    // har onboard only detects bundled plugins.
    if (manifest.detect && !PLUGIN_PATH) {
      const fx = makeFixture('onboard', { onboard: true });
      const ledger = fx.ok && JSON.parse(fs.readFileSync(path.join(fx.dir, '.har/plugins.json'), 'utf8'));
      check('har onboard detects and installs the plugin', fx.ok && ledger.plugins.some((p) => p.id === PLUGIN), fx.ok ? '' : fx.log.slice(-400));
    }
    const fx = makeFixture('explicit');
    if (!check('har env init + add-plugin succeed', fx.ok, fx.log.slice(-400))) return;
    const skips = new Set(['skipCi']);
    for (const f of [...(manifest.files || []), ...(manifest.optionalFiles || []).filter((f) => !skips.has(f.skipFlag))]) {
      const dest = path.join(fx.dir, f.dest);
      check(`installed ${f.dest}`, fs.existsSync(dest));
      if (f.executable && fs.existsSync(dest)) check(`${f.dest} is executable`, (fs.statSync(dest).mode & 0o111) !== 0);
    }
    const registry = JSON.parse(fs.readFileSync(path.join(fx.dir, '.har/stages.json'), 'utf8'));
    const verifyLine = JSON.parse(fs.readFileSync(path.join(fx.dir, '.har/lines/verify/line.json'), 'utf8'));
    for (const s of stages) {
      check(`stage ${s.id} registered`, registry.stages.some((r) => r.id === s.id));
      check(`stage ${s.id} on the verify line at ${s.tier}`, verifyLine.gate.stages.some((g) => g.id === s.id && g.tier === s.tier),
        JSON.stringify(verifyLine.gate.stages.map((g) => `${g.id}@${g.tier}`)));
    }
    if (PLUGIN_PATH) {
      // har env doctor, which gates har env launch, on the installed plugin: every HARNESS_* setting
      // it mentions, written to the fixture's harness.env, is known, and its files raise no error
      // (for example a stage script still sourcing the retired agent-slot.sh).
      const installed = [...(manifest.files || []), ...(manifest.optionalFiles || [])].map((f) => f.dest);
      const settings = mentionedSettings(installed.map((d) => path.join(fx.dir, d)).filter((f) => fs.existsSync(f)));
      const envFile = path.join(fx.dir, '.har/harness.env');
      const original = fs.readFileSync(envFile, 'utf8');
      fs.appendFileSync(envFile, `\n${settings.map((k) => `${k}=x`).join('\n')}\n`);
      const doctor = har(['env', 'doctor', '--json'], fx.dir);
      fs.writeFileSync(envFile, original);
      const findings = parseJson(doctor.out)?.findings;
      fs.writeFileSync(path.join(ART, 'doctor.json'), doctor.out);
      if (check('har env doctor --json prints its result', Array.isArray(findings), (doctor.out + doctor.err).slice(-300))) {
        const unknown = settings.filter((k) => findings.some((f) => f.message?.startsWith(`Unknown key ${k} `)));
        check('har env launch accepts every HARNESS_* setting it documents', !unknown.length,
          `add to the settings in template.manifest.json: ${unknown.join(', ')}`);
        const own = findings.filter((f) => f.severity === 'error' && f.file && installed.includes(`.har/${f.file}`));
        check('har env doctor finds no error in the plugin\'s files', !own.length, own.map((f) => f.message).join('; '));
      }
    }
    const again = har(['env', 'add-plugin', INSTALL_SPEC], fx.dir);
    check('re-install without --force is refused', again.code !== 0);
  },

  behaviour() {
    const fx = makeFixture('behaviour');
    if (!check('fixture harnessed', fx.ok, fx.log.slice(-400))) return;
    withSlot(fx.dir, (workDir) => {
      for (const c of sample?.cases || []) {
        if (!applyCase(c, workDir, fx.dir)) { cleanupCase(c, workDir, fx.dir); continue; }
        const stageId = c.stage || stages[0].id;
        const r = runStage(c, stageId, workDir, fx.dir);
        const text = r.out + r.err;
        fs.writeFileSync(path.join(ART, `case-${c.name.replace(/\W+/g, '-')}.log`), text);
        const result = parseJson(r.out);
        const e = c.expect || {};
        const problems = [];
        if (e.exit !== undefined && r.code !== e.exit) problems.push(`exit ${r.code}, want ${e.exit}`);
        if (e.status && !result) problems.push('stdout is not one JSON result');
        else if (e.status && result.status !== e.status) problems.push(`status ${result.status}, want ${e.status}`);
        const vars = slotVars(workDir);
        for (const m of (e.match || []).map((x) => expand(x, vars))) if (!new RegExp(m).test(text)) problems.push(`output lacks /${m}/`);
        check(`[${c.kind}] ${c.name}`, !problems.length, problems.join('; '));
        cleanupCase(c, workDir, fx.dir);
      }
    });
  },

  verify() {
    // Quick verify stops at the first failing stage, and the profile's stock stages
    // (typecheck, lint, ...) have nothing to run in a sample repo: make them no-ops
    // so the verify result depends on the plugin's stages alone.
    const own = new Set(stages.map((s) => s.id));
    const fx = makeFixture('verify', { prepare(dir) {
      const file = path.join(dir, '.har/stages.json');
      const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
      const onVerify = new Set(JSON.parse(fs.readFileSync(path.join(dir, '.har/lines/verify/line.json'), 'utf8')).gate.stages.map((g) => g.id));
      for (const st of registry.stages) {
        if (onVerify.has(st.id) && !own.has(st.id)) { delete st.script; st.command = 'true'; }
      }
      fs.writeFileSync(file, JSON.stringify(registry, null, 2) + '\n');
    } });
    if (!check('fixture harnessed', fx.ok, fx.log.slice(-400))) return;
    const pass = sample?.cases?.find((c) => c.kind === 'pass' && c.run !== 'direct');
    const fail = sample?.cases?.find((c) => c.kind === 'fail' && c.run !== 'direct');
    withSlot(fx.dir, (workDir) => {
      for (const [c, want] of [[pass, true], [fail, false]]) {
        if (!c) { check(`sample has a ${want ? 'pass' : 'fail'} case for verify`, false); continue; }
        if (!applyCase(c, workDir, fx.dir)) { cleanupCase(c, workDir, fx.dir); continue; }
        for (const s of stages) {
          const vars = slotVars(workDir);
          const env = Object.fromEntries(Object.entries(c.env || {}).map(([k, x]) => [k, expand(x, vars)]));
          const v = har(['env', 'verify', SLOT, '--json', ...(s.tier === 'full' ? ['--full'] : [])], fx.dir, env);
          const report = parseJson(v.out);
          const entry = report?.stages?.find((x) => x.name === s.id);
          check(`verify runs ${s.id} and it ${want ? 'passes' : 'fails'} on "${c.name}"`, entry && entry.pass === want,
            entry ? `pass=${entry.pass}` : report ? 'stage missing from verify' : 'verify --json printed no JSON result');
          if (!want) check(`verify fails overall on "${c.name}"`, v.code !== 0);
        }
        cleanupCase(c, workDir, fx.dir);
      }
    });
  },
};

if (!stations[station]) finish(`Unknown station ${station}; use static, install, behaviour or verify`);
try { stations[station](); } catch (err) { finish(String(err?.stack || err)); }
finish();
