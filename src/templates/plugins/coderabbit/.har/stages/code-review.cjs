#!/usr/bin/env node
/*
 * HAR code-review stage logic (installed by `har env add-plugin coderabbit`).
 *
 * The shell wrapper (code-review.sh) runs `node code-review.cjs run`.
 * Plain CommonJS, no dependencies: it runs on any Node >= 18 without an install
 * step, and exports its pure helpers for tests.
 *
 * The stage runs `coderabbit review --agent` on the slot's diff (everything since
 * the slot's base commit, including uncommitted and untracked files), saves the
 * NDJSON output, and fails when the review did not complete or reports a finding
 * at or above the gate that is not declined with a reason.
 *
 * Files, per slot, under <work dir>/.har/artifacts/code-review/:
 *   review.ndjson   `coderabbit review --agent` output (this run)
 *   coderabbit.log  the CLI's stderr (an API key from CODERABBIT_API_KEY is masked)
 *   declined.json   optional, kept across runs: { "<finding id>": "why it does not apply" }
 *   findings.json   every finding with its id, severity and whether it blocks
 *   report.json     the stage result, for the evidence pipeline
 *   report.md       a short summary and the findings table
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const STAGE_ID = 'code-review';
const SEVERITIES = ['none', 'info', 'trivial', 'minor', 'major', 'critical'];
const GATES = ['critical', 'major', 'minor', 'trivial', 'info'];
const DEFAULT_GATE = 'major';
const REGIONS = ['us', 'eu'];
const DEFAULT_TIMEOUT_MS = 25 * 60 * 1000;
const REVIEW_FILE = 'review.ndjson';
const LOG_FILE = 'coderabbit.log';
const DECLINED_FILE = 'declined.json';
const LIST_MAX = 20;
const INSTALL_HELP =
  'Install the CodeRabbit CLI (curl -fsSL https://cli.coderabbit.ai/install.sh | sh, or brew install coderabbit), then sign in with coderabbit auth login';

function log(message) {
  process.stderr.write(`==> [${STAGE_ID}] ${message}\n`);
}

function git(workDir, args) {
  try {
    return execFileSync('git', args, { cwd: workDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function resolveBase(workDir, harnessDir, agentId) {
  const slot = harnessDir ? readJson(path.join(harnessDir, 'slots', `agent-${agentId}.json`)) : null;
  if (slot && slot.baseCommit) return slot.baseCommit;
  for (const ref of ['origin/HEAD', 'origin/main', 'main']) {
    const base = git(workDir, ['merge-base', 'HEAD', ref]);
    if (base) return base;
  }
  return '';
}

/** Files this session changed: committed since base, uncommitted, untracked, minus .har/. */
function changedFiles(workDir, base) {
  const files = new Set();
  const add = (out) => out.split('\n').map((s) => s.trim()).filter(Boolean).forEach((f) => files.add(f));
  if (base) add(git(workDir, ['diff', '--name-only', `${base}...HEAD`]));
  add(git(workDir, ['diff', '--name-only', 'HEAD']));
  add(git(workDir, ['ls-files', '--others', '--exclude-standard']));
  return [...files].filter((f) => !f.startsWith('.har/')).sort();
}

/** The CLI to run: HARNESS_CODERABBIT_BIN (relative paths are from the work dir), else coderabbit on PATH. */
function resolveCli(env, workDir) {
  const configured = String(env.HARNESS_CODERABBIT_BIN || '').trim();
  const candidates = [];
  if (configured) {
    if (configured.includes('/')) candidates.push(path.resolve(workDir, configured));
    else for (const dir of String(env.PATH || '').split(path.delimiter)) if (dir) candidates.push(path.join(dir, configured));
  } else {
    for (const dir of String(env.PATH || '').split(path.delimiter)) {
      if (!dir) continue;
      candidates.push(path.join(dir, 'coderabbit'), path.join(dir, 'cr'));
    }
  }
  for (const file of candidates) {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* keep looking */
    }
  }
  return '';
}

function reviewArgs(base, { apiKey = '', region = '' } = {}) {
  const args = ['review', '--agent', ...(base ? ['--base-commit', base] : []), '--include-untracked'];
  if (apiKey) args.push(...(region ? ['--region', region] : []), '--api-key', apiKey);
  return args;
}

function redactFile(file, secret) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes(secret)) fs.writeFileSync(file, text.split(secret).join('***'));
  } catch {
    /* nothing written */
  }
}

function redactArgs(args) {
  return args.map((arg, i) => (args[i - 1] === '--api-key' ? '***' : arg));
}

function parseLines(text) {
  const events = [];
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const event = JSON.parse(line);
      if (event && typeof event === 'object') events.push(event);
    } catch {
      /* not JSON */
    }
  }
  return events;
}

/** true / false from `coderabbit auth status --agent`, or undefined when it cannot tell. */
function parseAuthStatus(text) {
  let authenticated;
  for (const event of parseLines(text)) {
    if (typeof event.authenticated === 'boolean') authenticated = event.authenticated;
    if (event.reviewCredentialStatus === 'reauthentication_required') authenticated = false;
  }
  return authenticated;
}

function severityRank(severity) {
  const rank = SEVERITIES.indexOf(String(severity || '').toLowerCase());
  return rank < 0 ? 0 : rank;
}

function findingText(event) {
  return String(event.title || event.comment || event.codegenInstructions || '').trim();
}

/** Stable across re-reviews of the same issue: file + what CodeRabbit says about it. */
function findingId(event) {
  const key = `${event.fileName || ''}\n${findingText(event)}`;
  return crypto.createHash('sha1').update(key).digest('hex').slice(0, 10);
}

function firstLine(text, max = 100) {
  const line = String(text || '').split('\n').map((s) => s.trim()).find(Boolean) || '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Parse `coderabbit review --agent` NDJSON. Unknown event types are ignored. */
function parseReview(text) {
  const parsed = { findings: [], complete: null, errors: [], actionRequired: null, badLines: 0, events: 0 };
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      parsed.badLines += 1;
      continue;
    }
    if (!event || typeof event !== 'object') {
      parsed.badLines += 1;
      continue;
    }
    parsed.events += 1;
    if (event.type === 'finding') parsed.findings.push(event);
    else if (event.type === 'complete') parsed.complete = event;
    else if (event.type === 'error') parsed.errors.push(event);
    else if (event.type === 'action_required') parsed.actionRequired = event;
  }
  return parsed;
}

/** Why the review cannot be trusted as a whole review of the diff. */
function incompleteReasons(parsed) {
  const reasons = [];
  for (const error of parsed.errors) {
    const kind = error.errorType ? ` (${error.errorType})` : '';
    reasons.push(`CodeRabbit reported an error${kind}: ${firstLine(error.message || error.error || 'no message')}`);
  }
  const done = parsed.complete;
  // Sign-in and paid-review confirmation end the run with action_required instead of an error.
  const pending = parsed.actionRequired;
  if (pending && !done) {
    const command = pending.command ? ` (run: ${pending.command})` : '';
    reasons.push(`CodeRabbit is waiting for a person${command}: ${firstLine(pending.message || pending.action, 160)}`);
  }
  if (!done) {
    reasons.push('the review did not finish: no "complete" event in review.ndjson');
    return reasons;
  }
  if (done.outcome === 'failed') reasons.push(`the review failed: ${firstLine(done.message || 'outcome "failed"')}`);
  if (Number(done.unreviewedFileCount) > 0) {
    reasons.push(`CodeRabbit did not review ${done.unreviewedFileCount} file(s)`);
  }
  return reasons;
}

function normalizeDeclined(raw) {
  const declined = new Map();
  const problems = [];
  if (raw === null || raw === undefined) return { declined, problems };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push(`${DECLINED_FILE} must be an object of "<finding id>": "<reason>"`);
    return { declined, problems };
  }
  for (const [id, reason] of Object.entries(raw)) {
    if (typeof reason === 'string' && reason.trim()) declined.set(id, reason.trim());
    else problems.push(`${DECLINED_FILE}: finding ${id} has no reason`);
  }
  return { declined, problems };
}

/** The gate decision, from the parsed review and the declined findings. */
function evaluate({ parsed, gate, declined }) {
  const gateRank = severityRank(gate);
  const findings = parsed.findings.map((event) => {
    const id = findingId(event);
    const severity = String(event.severity || 'none').toLowerCase();
    const atGate = severityRank(severity) >= gateRank;
    const reason = declined.get(id);
    return {
      id,
      severity,
      file: event.fileName || '',
      startLine: event.startLine,
      endLine: event.endLine,
      title: firstLine(findingText(event)),
      atGate,
      declined: reason,
      blocking: atGate && !reason,
    };
  });
  findings.sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || a.file.localeCompare(b.file));
  const bySeverity = {};
  for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
  const ids = new Set(findings.map((f) => f.id));
  const unknownDeclined = [...declined.keys()].filter((id) => !ids.has(id));
  return {
    findings,
    bySeverity,
    blocking: findings.filter((f) => f.blocking),
    declinedAtGate: findings.filter((f) => f.atGate && f.declined),
    unknownDeclined,
  };
}

function location(f) {
  if (!f.startLine) return f.file;
  return f.endLine && f.endLine !== f.startLine ? `${f.file}:${f.startLine}-${f.endLine}` : `${f.file}:${f.startLine}`;
}

function renderMarkdown(result) {
  const lines = ['# CodeRabbit review', ''];
  const verdict = result.status === 'pass' ? 'Pass' : 'Fail';
  lines.push(`**${verdict}.** ${result.summary}`, '');
  if (result.gate) lines.push(`Gate: findings at \`${result.gate}\` or above block unless declined with a reason.`, '');
  const rows = result.findingsList || [];
  if (rows.length) {
    lines.push('| ID | Severity | Location | Finding | Status |', '|---|---|---|---|---|');
    for (const f of rows) {
      const status = f.blocking ? 'blocking' : f.declined ? `declined: ${firstLine(f.declined, 80)}` : 'below gate';
      const cell = (s) => String(s).replace(/\|/g, '\\|');
      lines.push(`| ${f.id} | ${f.severity} | ${cell(location(f))} | ${cell(f.title)} | ${cell(status)} |`);
    }
    lines.push('');
  }
  for (const reason of result.incomplete || []) lines.push(`- Incomplete: ${reason}`);
  if (result.error) lines.push(`- Error: ${result.error}`);
  return `${lines.join('\n').trimEnd()}\n`;
}

function defaultExec(cli, args, { cwd, env, timeoutMs, stdoutFile, stderrFile }) {
  const out = fs.openSync(stdoutFile, 'w');
  const err = fs.openSync(stderrFile, 'a');
  try {
    const r = spawnSync(cli, args, { cwd, env, stdio: ['ignore', out, err], timeout: timeoutMs, killSignal: 'SIGTERM' });
    return { code: r.status, timedOut: Boolean(r.error && r.error.code === 'ETIMEDOUT'), error: r.error };
  } finally {
    fs.closeSync(out);
    fs.closeSync(err);
  }
}

function run(env = process.env, deps = {}) {
  const exec = deps.exec || defaultExec;
  const agentId = env.AGENT_ID || '';
  const workDir = env.WORK_DIR;
  if (!workDir) throw new Error(`No slot work dir for agent ${agentId}: run har env launch ${agentId} first`);
  const harnessDir = env.HAR_HARNESS_DIR || '';
  const outDir = path.join(workDir, '.har', 'artifacts', STAGE_ID);
  const reviewPath = path.join(outDir, REVIEW_FILE);
  const logPath = path.join(outDir, LOG_FILE);
  const declinedPath = path.join(outDir, DECLINED_FILE);
  const artifacts = [{ path: `.har/artifacts/${STAGE_ID}`, kind: 'directory' }];

  const requested = String(env.HARNESS_CODERABBIT_GATE || '').trim().toLowerCase();
  const warnings = [];
  let gate = DEFAULT_GATE;
  if (requested && GATES.includes(requested)) gate = requested;
  else if (requested) warnings.push(`HARNESS_CODERABBIT_GATE=${requested} is not one of ${GATES.join(', ')}; using ${DEFAULT_GATE}`);
  const timeoutMs = Number(env.HARNESS_CODERABBIT_TIMEOUT_MS) > 0 ? Number(env.HARNESS_CODERABBIT_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
  const apiKey = String(env.CODERABBIT_API_KEY || '').trim();
  let region = String(env.HARNESS_CODERABBIT_REGION || '').trim().toLowerCase();
  if (region && !REGIONS.includes(region)) {
    warnings.push(`HARNESS_CODERABBIT_REGION=${region} is not one of ${REGIONS.join(', ')}; ignored`);
    region = '';
  }

  fs.mkdirSync(outDir, { recursive: true });
  for (const file of [REVIEW_FILE, LOG_FILE, 'findings.json', 'report.json', 'report.md']) {
    fs.rmSync(path.join(outDir, file), { force: true });
  }

  const base = resolveBase(workDir, harnessDir, agentId);
  const changed = changedFiles(workDir, base);
  const args = reviewArgs(base, { apiKey, region });
  const result = { status: 'pass', stageId: STAGE_ID, kind: 'test', gate, base: base || undefined };

  const finish = (fields) => {
    Object.assign(result, fields);
    if (warnings.length) result.warnings = warnings;
    result.artifacts = artifacts;
    writeJson(path.join(outDir, 'report.json'), result);
    fs.writeFileSync(path.join(outDir, 'report.md'), renderMarkdown(result));
    delete result.findingsList;
    return result;
  };

  if (changed.length === 0) {
    log('No changes in this session, nothing to review');
    return finish({ summary: 'No changes in this session, nothing to review.', skipped: true });
  }

  const cli = resolveCli(env, workDir);
  if (!cli) {
    const what = env.HARNESS_CODERABBIT_BIN ? `HARNESS_CODERABBIT_BIN=${env.HARNESS_CODERABBIT_BIN} is not an executable file` : 'coderabbit CLI not found on PATH';
    log(`✗ ${what}`);
    log(`  ${INSTALL_HELP}`);
    return finish({ status: 'fail', summary: 'CodeRabbit CLI not available.', error: `${what}. ${INSTALL_HELP}`, changed_files: changed.length });
  }
  result.command = [path.basename(cli), ...redactArgs(args)].join(' ');
  result.auth = apiKey ? 'api-key' : 'saved-login';

  // Without a saved sign-in, `review` starts a browser login and waits; check first.
  // An API key from the environment needs no saved sign-in.
  const authFile = path.join(outDir, 'auth-status.ndjson');
  let authenticated;
  if (!apiKey) {
    exec(cli, ['auth', 'status', '--agent'], { cwd: workDir, env, timeoutMs: 60000, stdoutFile: authFile, stderrFile: logPath });
    authenticated = parseAuthStatus(fs.existsSync(authFile) ? fs.readFileSync(authFile, 'utf8') : '');
    fs.rmSync(authFile, { force: true });
  }
  if (authenticated === false) {
    const error =
      'CodeRabbit CLI is not signed in. Run coderabbit auth login, save an API key with coderabbit auth login --api-key <key>, or export CODERABBIT_API_KEY';
    log(`✗ ${error}`);
    return finish({ status: 'fail', summary: 'CodeRabbit CLI is not signed in.', error, changed_files: changed.length });
  }

  log(`${result.command} on ${changed.length} changed file(s); this can take several minutes`);
  const ran = exec(cli, args, { cwd: workDir, env, timeoutMs, stdoutFile: reviewPath, stderrFile: logPath });
  if (apiKey) for (const file of [reviewPath, logPath]) redactFile(file, apiKey);
  const parsed = parseReview(fs.existsSync(reviewPath) ? fs.readFileSync(reviewPath, 'utf8') : '');

  if (parsed.events === 0) {
    const why = ran.timedOut
      ? `timed out after ${Math.round(timeoutMs / 60000)}m (HARNESS_CODERABBIT_TIMEOUT_MS)`
      : ran.error
        ? ran.error.message
        : `exited ${ran.code} without --agent output`;
    const error = `coderabbit review ${why}, see .har/artifacts/${STAGE_ID}/${LOG_FILE}`;
    log(`✗ ${error}`);
    return finish({ status: 'fail', summary: 'CodeRabbit produced no review.', error, changed_files: changed.length });
  }
  if (parsed.badLines) warnings.push(`${parsed.badLines} line(s) of ${REVIEW_FILE} are not JSON and were skipped`);
  if (parsed.complete && parsed.complete.reused) {
    warnings.push('CodeRabbit reused an earlier review (reused: true), so it may not reflect the latest changes');
  }

  const incomplete = incompleteReasons(parsed);
  if (ran.timedOut) incomplete.push(`coderabbit review timed out after ${Math.round(timeoutMs / 60000)}m (HARNESS_CODERABBIT_TIMEOUT_MS)`);
  else if (ran.code !== 0 && ran.code !== null && incomplete.length === 0) incomplete.push(`coderabbit review exited ${ran.code}`);

  const declinedRaw = fs.existsSync(declinedPath) ? readJson(declinedPath) : undefined;
  const { declined, problems } = normalizeDeclined(declinedRaw);
  if (declinedRaw === null) problems.push(`${DECLINED_FILE} is not valid JSON`);
  warnings.push(...problems);
  const outcome = evaluate({ parsed, gate, declined });
  if (outcome.unknownDeclined.length) {
    warnings.push(`${DECLINED_FILE} lists finding(s) this review does not report: ${outcome.unknownDeclined.join(', ')}`);
  }

  writeJson(path.join(outDir, 'findings.json'), outcome.findings);

  const fail = incomplete.length > 0 || outcome.blocking.length > 0;
  const parts = [`${outcome.findings.length} finding(s)`, `${outcome.blocking.length} blocking at ${gate} or above`];
  if (outcome.declinedAtGate.length) parts.push(`${outcome.declinedAtGate.length} declined`);
  if (incomplete.length) parts.push('review incomplete');
  const summary = `${parts.join(', ')}.`;

  if (fail) {
    log(`✗ ${summary}`);
    for (const reason of incomplete) log(`  incomplete: ${reason}`);
    for (const f of outcome.blocking.slice(0, LIST_MAX)) log(`  blocking ${f.id} [${f.severity}] ${location(f)}: ${f.title}`);
    if (outcome.blocking.length) {
      log(`  Each blocking finding fails the stage until the code no longer has it, or it is declined with a reason in .har/artifacts/${STAGE_ID}/${DECLINED_FILE}`);
    }
  } else {
    log(`✓ ${summary}`);
  }

  return finish({
    status: fail ? 'fail' : 'pass',
    summary,
    changed_files: changed.length,
    findings_count: outcome.findings.length,
    by_severity: outcome.bySeverity,
    blocking_count: outcome.blocking.length,
    blocking: outcome.blocking.slice(0, LIST_MAX).map((f) => ({ id: f.id, severity: f.severity, location: location(f), title: f.title })),
    declined_count: outcome.declinedAtGate.length,
    incomplete: incomplete.length ? incomplete : undefined,
    findingsList: outcome.findings,
  });
}

if (require.main === module) {
  const [command] = process.argv.slice(2);
  if (command !== 'run') {
    process.stderr.write('Usage: node code-review.cjs run\n');
    process.exit(2);
  }
  let result;
  try {
    result = run();
  } catch (error) {
    result = { status: 'fail', stageId: STAGE_ID, kind: 'test', error: error.message };
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.status === 'pass' ? 0 : 1);
}

module.exports = {
  GATES,
  SEVERITIES,
  findingId,
  parseReview,
  parseAuthStatus,
  incompleteReasons,
  normalizeDeclined,
  evaluate,
  reviewArgs,
  redactArgs,
  resolveCli,
  renderMarkdown,
  run,
};
