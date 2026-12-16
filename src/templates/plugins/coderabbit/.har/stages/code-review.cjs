#!/usr/bin/env node
/*
 * HAR code-review stage logic (installed by `har env add-plugin coderabbit`).
 *
 * The shell wrapper (code-review.sh) runs `node code-review.cjs run`.
 * Plain CommonJS, no dependencies: it runs on any Node >= 18 without an install
 * step, and exports its pure helpers for tests.
 *
 * HAR never calls a model, and this stage never runs CodeRabbit. The coding
 * agent already in the session runs `coderabbit review --agent` and saves its
 * NDJSON output. The stage checks that the saved review covers the session as
 * it is now, that CodeRabbit finished it, and that every finding at or above
 * the gate was fixed (a later review no longer reports it) or declined with a
 * reason.
 *
 * Files, per slot, under <work dir>/.har/artifacts/code-review/:
 *   review.ndjson   `coderabbit review --agent` output (written by the agent)
 *   declined.json   { "<finding id>": "why it does not apply" } (written by the agent)
 *   findings.json   every finding with its id, severity and whether it blocks
 *   report.json     the stage result, for the evidence pipeline
 *   report.md       a short summary and the findings table
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const STAGE_ID = 'code-review';
const SEVERITIES = ['none', 'info', 'trivial', 'minor', 'major', 'critical'];
const GATES = ['critical', 'major', 'minor', 'trivial', 'info'];
const DEFAULT_GATE = 'major';
const REVIEW_FILE = 'review.ndjson';
const DECLINED_FILE = 'declined.json';
const LIST_MAX = 20;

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

function mtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function realpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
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

function onPath(command, env) {
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, command), fs.constants.X_OK);
      return true;
    } catch {
      /* keep looking */
    }
  }
  return false;
}

function reviewCommand(base) {
  const scope = base ? ` --base-commit ${base}` : '';
  return `coderabbit review --agent${scope} --include-untracked > .har/artifacts/code-review/${REVIEW_FILE}`;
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
  const parsed = { context: null, findings: [], complete: null, errors: [], actionRequired: null, badLines: 0, events: 0 };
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
    if (event.type === 'review_context') parsed.context = event;
    else if (event.type === 'finding') parsed.findings.push(event);
    else if (event.type === 'complete') parsed.complete = event;
    else if (event.type === 'error') parsed.errors.push(event);
    else if (event.type === 'action_required') parsed.actionRequired = event;
  }
  return parsed;
}

/** Why the saved review cannot be trusted as a whole review of the session. */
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

/** The gate decision, from the parsed review and the agent's declined findings. */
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
  if ((result.stale_files || []).length) lines.push(`- Changed after the review: ${result.stale_files.join(', ')}`);
  return `${lines.join('\n').trimEnd()}\n`;
}

function run(env = process.env) {
  const agentId = env.AGENT_ID || '';
  const workDir = env.WORK_DIR;
  if (!workDir) throw new Error(`No slot work dir for agent ${agentId}: run har env launch ${agentId} first`);
  const harnessDir = env.HAR_HARNESS_DIR || '';
  const outDir = path.join(workDir, '.har', 'artifacts', STAGE_ID);
  const reviewPath = path.join(outDir, REVIEW_FILE);
  const declinedPath = path.join(outDir, DECLINED_FILE);
  const artifacts = [{ path: `.har/artifacts/${STAGE_ID}`, kind: 'directory' }];

  const requested = String(env.CODE_REVIEW_GATE || '').trim().toLowerCase();
  const warnings = [];
  let gate = DEFAULT_GATE;
  if (requested && GATES.includes(requested)) gate = requested;
  else if (requested) warnings.push(`CODE_REVIEW_GATE=${requested} is not one of ${GATES.join(', ')}; using ${DEFAULT_GATE}`);

  const base = resolveBase(workDir, harnessDir, agentId);
  const changed = changedFiles(workDir, base);
  const command = reviewCommand(base);
  const result = { status: 'pass', stageId: STAGE_ID, kind: 'custom', gate, base: base || undefined, command };

  const finish = (fields) => {
    Object.assign(result, fields);
    if (warnings.length) result.warnings = warnings;
    result.artifacts = artifacts;
    fs.mkdirSync(outDir, { recursive: true });
    const report = { ...result };
    writeJson(path.join(outDir, 'report.json'), report);
    fs.writeFileSync(path.join(outDir, 'report.md'), renderMarkdown(result));
    delete result.findingsList;
    return result;
  };

  if (changed.length === 0) {
    log('No changes in this session, nothing to review');
    return finish({ summary: 'No changes in this session, nothing to review.', skipped: true });
  }

  if (!fs.existsSync(reviewPath)) {
    const actions = [`In ${workDir}, run: ${command}`, 'It can take several minutes. Then run this stage again.'];
    if (!onPath('coderabbit', env)) {
      log('✗ No saved review, and the coderabbit CLI is not on PATH.');
      log('  Install it: curl -fsSL https://cli.coderabbit.ai/install.sh | sh   (or brew install coderabbit)');
      log('  Sign in:    coderabbit auth login   (headless: coderabbit auth login --api-key <key>)');
      for (const a of actions) log(`  ${a}`);
      return finish({
        status: 'fail',
        summary: 'No CodeRabbit review saved for this session.',
        error: 'coderabbit CLI not found on PATH. Install it from https://cli.coderabbit.ai/install.sh (or brew install coderabbit), sign in with coderabbit auth login, then save a review',
        changed_files: changed.length,
        actions,
      });
    }
    log(`✗ No saved review. ${actions[0]}`);
    log(`  ${actions[1]}`);
    return finish({
      status: 'fail',
      summary: 'No CodeRabbit review saved for this session.',
      error: `no review at .har/artifacts/${STAGE_ID}/${REVIEW_FILE}`,
      changed_files: changed.length,
      actions,
    });
  }

  const parsed = parseReview(fs.readFileSync(reviewPath, 'utf8'));
  if (parsed.events === 0) {
    const error = `.har/artifacts/${STAGE_ID}/${REVIEW_FILE} is not coderabbit review --agent output (no JSON events)`;
    log(`✗ ${error}`);
    return finish({ status: 'fail', summary: 'The saved review could not be read.', error, actions: [`Run: ${command}`] });
  }
  if (parsed.badLines) warnings.push(`${parsed.badLines} line(s) of ${REVIEW_FILE} are not JSON and were skipped`);
  if (parsed.complete && parsed.complete.reused) {
    warnings.push('CodeRabbit reused an earlier review (reused: true), so it may not reflect the latest changes');
  }

  const incomplete = incompleteReasons(parsed);

  const reviewedDir = parsed.context && parsed.context.workingDirectory;
  if (reviewedDir && realpath(reviewedDir) !== realpath(workDir)) {
    incomplete.push(`the review ran in ${reviewedDir}, not in this slot's work dir ${workDir}`);
  }

  const reviewedAt = mtime(reviewPath);
  const stale = changed.filter((f) => mtime(path.join(workDir, f)) > reviewedAt);

  const declinedRaw = fs.existsSync(declinedPath) ? readJson(declinedPath) : undefined;
  const { declined, problems } = normalizeDeclined(declinedRaw);
  if (declinedRaw === null) problems.push(`${DECLINED_FILE} is not valid JSON`);
  warnings.push(...problems);
  const outcome = evaluate({ parsed, gate, declined });
  if (outcome.unknownDeclined.length) {
    warnings.push(`${DECLINED_FILE} lists finding(s) the latest review does not report: ${outcome.unknownDeclined.join(', ')}`);
  }

  writeJson(path.join(outDir, 'findings.json'), outcome.findings);

  const actions = [];
  if (incomplete.length) actions.push(`Fix the cause, then run the review again: ${command}`);
  if (stale.length) actions.push(`Files changed after the review was saved. Run it again: ${command}`);
  if (outcome.blocking.length) {
    actions.push(
      `Fix each blocking finding and run the review again, or record why it does not apply in .har/artifacts/${STAGE_ID}/${DECLINED_FILE} as { "<id>": "<reason>" }`,
    );
  }

  const fail = incomplete.length > 0 || stale.length > 0 || outcome.blocking.length > 0;
  const parts = [`${outcome.findings.length} finding(s)`, `${outcome.blocking.length} blocking at ${gate} or above`];
  if (outcome.declinedAtGate.length) parts.push(`${outcome.declinedAtGate.length} declined`);
  if (incomplete.length) parts.push('review incomplete');
  if (stale.length) parts.push(`${stale.length} file(s) changed after the review`);
  const summary = `${parts.join(', ')}.`;

  if (fail) {
    log(`✗ ${summary}`);
    for (const reason of incomplete) log(`  incomplete: ${reason}`);
    for (const f of stale.slice(0, LIST_MAX)) log(`  changed after review: ${f}`);
    for (const f of outcome.blocking.slice(0, LIST_MAX)) log(`  blocking ${f.id} [${f.severity}] ${location(f)}: ${f.title}`);
    for (const a of actions) log(`  → ${a}`);
  } else {
    log(`✓ ${summary}`);
  }

  return finish({
    status: fail ? 'fail' : 'pass',
    summary,
    changed_files: changed.length,
    reviewed_at: new Date(reviewedAt).toISOString(),
    findings_count: outcome.findings.length,
    by_severity: outcome.bySeverity,
    blocking_count: outcome.blocking.length,
    blocking: outcome.blocking.slice(0, LIST_MAX).map((f) => ({ id: f.id, severity: f.severity, location: location(f), title: f.title })),
    declined_count: outcome.declinedAtGate.length,
    incomplete: incomplete.length ? incomplete : undefined,
    stale_files: stale.length ? stale.slice(0, LIST_MAX) : undefined,
    actions: actions.length ? actions : undefined,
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
    result = { status: 'fail', stageId: STAGE_ID, kind: 'custom', error: error.message };
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.status === 'pass' ? 0 : 1);
}

module.exports = {
  GATES,
  SEVERITIES,
  findingId,
  parseReview,
  incompleteReasons,
  normalizeDeclined,
  evaluate,
  reviewCommand,
  renderMarkdown,
  run,
};
