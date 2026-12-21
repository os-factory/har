#!/usr/bin/env node
/*
 * HAR stored-review stage logic (installed by `har env add-plugin clearance`).
 *
 * The shell wrapper (stored-review.sh) runs `node stored-review.cjs run`.
 * Plain CommonJS, no dependencies: it runs on any Node >= 18 without an install
 * step, and exports its pure helpers for tests.
 *
 * The stage reads a Clearance review that is already in the local store for the
 * slot's commit range. Clearance's CLI does not run a review. The stage fails
 * when a finding at or above the gate is still pending, or accepted and not
 * applied, unless it is declined with a reason.
 *
 * Files, per slot, under <work dir>/.har/artifacts/stored-review/:
 *   review.json     clearance show --json for the matching review (this run)
 *   clearance.log   the CLI's stderr (home paths and emails redacted)
 *   declined.json   optional, kept across runs: { "<id>": "why it does not apply" }
 *   findings.json   every finding with its id, severity, status and whether it blocks
 *   report.json     the stage result, for the evidence pipeline
 *   report.md       a short summary and the findings table
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const STAGE_ID = 'stored-review';
const SEVERITIES = ['nit', 'shouldFix', 'mustFix'];
const GATES = ['must-fix', 'should-fix', 'nit'];
const GATE_SEVERITY = { 'must-fix': 'mustFix', 'should-fix': 'shouldFix', nit: 'nit' };
const DEFAULT_GATE = 'must-fix';
const DEFAULT_TIMEOUT_MS = 60 * 1000;
const REVIEW_FILE = 'review.json';
const LOG_FILE = 'clearance.log';
const DECLINED_FILE = 'declined.json';
const LIST_MAX = 20;
const INSTALL_HELP =
  'Install Clearance for macOS (https://tryclearance.app/download) and put the clearance command on PATH from Settings, Integration';

function log(message) {
  process.stderr.write(`==> [${STAGE_ID}] ${message}\n`);
}

function git(workDir, args) {
  const env = { ...process.env };
  // A parent slot can export these. Git would then ignore workDir.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[key];
  try {
    return execFileSync('git', args, {
      cwd: workDir,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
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

function homeDir(env) {
  const home = String((env && env.HOME) || os.homedir() || '');
  return home.length > 1 ? home : '';
}

/** Home directories become `<home>` and email addresses become `<email>`. */
function redact(text, env) {
  let out = String(text ?? '');
  const home = homeDir(env);
  if (home) out = out.split(home).join('<home>');
  return out.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '<email>');
}

function redactFile(file, env) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const cleaned = redact(text, env);
    if (cleaned !== text) fs.writeFileSync(file, cleaned);
  } catch {
    /* nothing written */
  }
}

function resolveBase(workDir, harnessDir, agentId) {
  const slot = harnessDir ? readJson(path.join(harnessDir, 'slots', `agent-${agentId}.json`)) : null;
  // Only the slot this work dir belongs to. A verify run can export another
  // checkout's HAR_HARNESS_DIR, and that slot's base is a different repository.
  const slotDir = slot && slot.workDir ? path.resolve(String(slot.workDir)) : '';
  if (slot && slot.baseCommit && slotDir && slotDir === path.resolve(workDir)) {
    return String(slot.baseCommit).toLowerCase();
  }
  for (const ref of ['origin/HEAD', 'origin/main', 'main']) {
    const base = git(workDir, ['merge-base', 'HEAD', ref]);
    if (base) return base.toLowerCase();
  }
  return '';
}

/**
 * The Clearance store is keyed on the main working tree. A linked worktree
 * would key an empty store, so every clearance command gets -C of the main tree.
 */
function mainWorktree(workDir) {
  const common = git(workDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const gitDir = git(workDir, ['rev-parse', '--path-format=absolute', '--git-dir']);
  if (!common || !gitDir) return workDir;
  if (path.resolve(common) === path.resolve(gitDir)) return workDir;
  const resolved = path.resolve(common);
  const suffix = `${path.sep}.git`;
  if (resolved.endsWith(suffix)) return resolved.slice(0, -suffix.length);
  return workDir;
}

function namesFrom(text) {
  return String(text || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Committed names since base, plus uncommitted and untracked names. `.har/` is ignored. */
function diffNames(workDir, base) {
  const outside = (names) => names.filter((file) => !file.startsWith('.har/'));
  const committed = base ? outside(namesFrom(git(workDir, ['diff', '--name-only', `${base}...HEAD`]))) : [];
  const uncommitted = outside([
    ...namesFrom(git(workDir, ['diff', '--name-only', 'HEAD'])),
    ...namesFrom(git(workDir, ['ls-files', '--others', '--exclude-standard'])),
  ]);
  return {
    committed: [...new Set(committed)].sort(),
    uncommitted: [...new Set(uncommitted)].sort(),
  };
}

/** The CLI to run: HARNESS_CLEARANCE_BIN (relative paths are from the work dir), else clearance on PATH. */
function resolveCli(env, workDir) {
  const configured = String(env.HARNESS_CLEARANCE_BIN || '').trim();
  const candidates = [];
  if (configured) {
    if (configured.includes('/')) candidates.push(path.resolve(workDir, configured));
    else {
      for (const dir of String(env.PATH || '').split(path.delimiter)) {
        if (dir) candidates.push(path.join(dir, configured));
      }
    }
  } else {
    for (const dir of String(env.PATH || '').split(path.delimiter)) {
      if (dir) candidates.push(path.join(dir, 'clearance'));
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

function normalizeSeverity(value) {
  const key = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
  const mapped = {
    mustfix: 'mustFix',
    'must-fix': 'mustFix',
    error: 'mustFix',
    shouldfix: 'shouldFix',
    'should-fix': 'shouldFix',
    warning: 'shouldFix',
    nit: 'nit',
    info: 'nit',
  };
  return mapped[key] || '';
}

function severityRank(severity) {
  const rank = SEVERITIES.indexOf(normalizeSeverity(severity));
  return rank < 0 ? SEVERITIES.length : rank;
}

function sameSha(left, right) {
  const a = String(left || '').toLowerCase();
  const b = String(right || '').toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(a) || !/^[0-9a-f]{7,40}$/.test(b)) return false;
  if (a === b) return true;
  const shorter = a.length < b.length ? a : b;
  const longer = a.length < b.length ? b : a;
  return shorter.length >= 7 && longer.startsWith(shorter);
}

function shaOf(value) {
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    return /^[0-9a-f]{7,40}$/.test(text) ? text : '';
  }
  if (!value || typeof value !== 'object') return '';
  return shaOf(value.sha || value.SHA || value.commit || value.oid || value.id);
}

/** base and head commits from a list/show range, in the shapes Clearance prints. */
function rangeOf(review) {
  const range = review && (review.range || review.revisionRange);
  if (typeof range === 'string') {
    const parts = range.split(/\.{2,3}/);
    if (parts.length === 2) return { base: shaOf(parts[0]), head: shaOf(parts[1]) };
    return { base: '', head: '' };
  }
  if (range && typeof range === 'object') {
    return {
      base: shaOf(range.baseSHA || range.baseCommit || range.base),
      head: shaOf(range.headSHA || range.headCommit || range.head),
    };
  }
  return { base: '', head: '' };
}

function reviewsFrom(payload) {
  if (Array.isArray(payload)) return payload.filter((item) => item && typeof item === 'object');
  if (!payload || typeof payload !== 'object') return null;
  if (Array.isArray(payload.reviews)) return payload.reviews.filter((item) => item && typeof item === 'object');
  if (payload.id && (payload.range || payload.revisionRange)) return [payload];
  return null;
}

function reviewFrom(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.review && typeof payload.review === 'object') return payload.review;
  return payload;
}

function firstLine(text, max = 100) {
  const line = String(text || '')
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean) || '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function findingTitle(event) {
  return String(event.title || event.headline || '').trim();
}

function findingFile(event) {
  const locations = Array.isArray(event.locations) ? event.locations : [];
  const first = locations.find((location) => location && location.path);
  return first ? String(first.path) : '';
}

/** Stable across re-reviews of the same issue: file path + title. */
function findingId(event) {
  const key = `${findingFile(event)}\n${findingTitle(event)}`;
  return crypto.createHash('sha1').update(key).digest('hex').slice(0, 10);
}

function isDismissed(event) {
  return String(event.status || '').toLowerCase() === 'dismissed';
}

function isCompleted(event) {
  if (event.completedAt) return true;
  if (event.completed === true || event.wasCompleted === true) return true;
  return String(event.status || '').toLowerCase() === 'completed';
}

function dismissReason(event) {
  if (typeof event.reason === 'string' && event.reason.trim()) return event.reason.trim();
  if (typeof event.dismissReason === 'string' && event.dismissReason.trim()) return event.dismissReason.trim();
  return 'Dismissed in Clearance';
}

function locationOf(event) {
  const locations = Array.isArray(event.locations) ? event.locations : [];
  const first = locations.find((location) => location && location.path) || locations[0];
  if (!first || !first.path) return findingFile(event);
  const range = first.lineRange;
  if (!range || !range.start) return String(first.path);
  if (range.end && range.end !== range.start) return `${first.path}:${range.start}-${range.end}`;
  return `${first.path}:${range.start}`;
}

function normalizeDeclined(raw) {
  const declined = new Map();
  const problems = [];
  if (raw === null || raw === undefined) return { declined, problems };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push(`${DECLINED_FILE} must be an object of "<id>": "<reason>"`);
    return { declined, problems };
  }
  for (const [id, reason] of Object.entries(raw)) {
    if (typeof reason === 'string' && reason.trim()) declined.set(id, reason.trim());
    else problems.push(`${DECLINED_FILE}: finding ${id} has no reason`);
  }
  return { declined, problems };
}

/** The gate decision, from the stored findings and the declined ids. */
function evaluate({ findings, gate, declined }) {
  const gateRank = severityRank(GATE_SEVERITY[gate] || gate);
  const rows = (findings || []).map((event) => {
    const id = findingId(event);
    const severity = normalizeSeverity(event.severity) || String(event.severity || 'unknown');
    const atGate = severityRank(event.severity) >= gateRank;
    const dismissed = isDismissed(event);
    const completed = isCompleted(event);
    const storedReason = declined.get(id);
    const open = !dismissed && !completed;
    const blocking = atGate && open && !storedReason;
    let reason = storedReason || '';
    if (!reason && dismissed && atGate) reason = dismissReason(event);
    return {
      id,
      clearanceId: event.id ? String(event.id) : '',
      severity,
      status: String(event.status || (completed ? 'completed' : 'pending')),
      file: findingFile(event),
      location: locationOf(event),
      title: firstLine(findingTitle(event)),
      atGate,
      declined: reason,
      completed,
      blocking,
    };
  });
  rows.sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || a.file.localeCompare(b.file) || a.title.localeCompare(b.title));
  const bySeverity = {};
  for (const row of rows) bySeverity[row.severity] = (bySeverity[row.severity] || 0) + 1;
  const ids = new Set(rows.map((row) => row.id));
  return {
    findings: rows,
    bySeverity,
    blocking: rows.filter((row) => row.blocking),
    declinedAtGate: rows.filter((row) => row.atGate && row.declined && !row.blocking),
    unknownDeclined: [...declined.keys()].filter((id) => !ids.has(id)),
  };
}

function parseError(stderr) {
  const lines = String(stderr || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const event = JSON.parse(lines[i]);
      if (event && typeof event === 'object' && event.code && event.message) return event;
    } catch {
      /* not the error document */
    }
  }
  return null;
}

function waitsForPerson(text) {
  return /action required|\[y\/n\]|waiting for a person/i.test(String(text || ''));
}

function renderMarkdown(result) {
  const lines = ['# Clearance stored review', ''];
  const verdict = result.status === 'pass' ? 'Pass' : 'Fail';
  lines.push(`**${verdict}.** ${result.summary}`, '');
  if (result.gate) lines.push(`Gate: findings at \`${result.gate}\` or above block while they are pending, or accepted and not applied, unless declined with a reason.`, '');
  const rows = result.findingsList || [];
  if (rows.length) {
    lines.push('| ID | Severity | Status | Location | Finding | Decision |', '|---|---|---|---|---|---|');
    for (const row of rows) {
      const decision = row.blocking
        ? 'blocking'
        : row.declined
          ? `declined: ${firstLine(row.declined, 80)}`
          : row.completed
            ? 'applied'
            : 'below gate';
      const cell = (value) => String(value).replace(/\|/g, '\\|');
      lines.push(`| ${row.id} | ${row.severity} | ${row.status} | ${cell(row.location)} | ${cell(row.title)} | ${cell(decision)} |`);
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
    const ran = spawnSync(cli, args, {
      cwd,
      env,
      stdio: ['ignore', out, err],
      timeout: timeoutMs,
      killSignal: 'SIGTERM',
    });
    return { code: ran.status, timedOut: Boolean(ran.error && ran.error.code === 'ETIMEDOUT'), error: ran.error };
  } finally {
    fs.closeSync(out);
    fs.closeSync(err);
  }
}

function commandText(cli, calls) {
  const name = path.basename(cli);
  return calls
    .map((args) => [name, ...args.map((arg, index) => (args[index - 1] === '-C' ? '<main-worktree>' : arg))].join(' '))
    .join(' && ');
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

  const requested = String(env.HARNESS_CLEARANCE_GATE || '').trim().toLowerCase();
  const warnings = [];
  let gate = DEFAULT_GATE;
  if (requested && GATES.includes(requested)) gate = requested;
  else if (requested) warnings.push(`HARNESS_CLEARANCE_GATE=${requested} is not one of ${GATES.join(', ')}; using ${DEFAULT_GATE}`);
  const timeoutMs = Number(env.HARNESS_CLEARANCE_TIMEOUT_MS) > 0 ? Number(env.HARNESS_CLEARANCE_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;

  fs.mkdirSync(outDir, { recursive: true });
  for (const file of [REVIEW_FILE, LOG_FILE, 'findings.json', 'report.json', 'report.md', '.stdout']) {
    fs.rmSync(path.join(outDir, file), { force: true });
  }

  const head = git(workDir, ['rev-parse', 'HEAD']).toLowerCase();
  const base = resolveBase(workDir, harnessDir, agentId);
  const result = { status: 'pass', stageId: STAGE_ID, kind: 'test', gate, auth: 'none', base: base || undefined, head: head || undefined };

  const finish = (fields) => {
    const findingsList = fields.findingsList || [];
    delete fields.findingsList;
    Object.assign(result, fields);
    if (warnings.length) result.warnings = warnings;
    result.artifacts = artifacts;
    const safe = JSON.parse(redact(JSON.stringify(result), env));
    writeJson(path.join(outDir, 'report.json'), safe);
    const markdown = { ...safe, findingsList: JSON.parse(redact(JSON.stringify(findingsList), env)) };
    fs.writeFileSync(path.join(outDir, 'report.md'), renderMarkdown(markdown));
    return JSON.parse(redact(JSON.stringify(result), env));
  };

  if (!head) {
    const error = 'The slot work dir is not a git repository with a HEAD commit';
    log(`✗ ${error}`);
    return finish({ status: 'fail', summary: 'No git HEAD to compare.', error });
  }
  if (!base) {
    const error = 'Could not resolve the slot base commit (slot JSON baseCommit, then merge-base with origin/HEAD, origin/main, or main)';
    log(`✗ ${error}`);
    return finish({ status: 'fail', summary: 'No base commit to compare.', error });
  }

  const diff = diffNames(workDir, base);
  if (diff.committed.length === 0 && diff.uncommitted.length === 0) {
    log('No changes in this session, nothing to review');
    return finish({ summary: 'No changes in this session, nothing to review.', skipped: true, changed_files: 0 });
  }
  if (diff.uncommitted.length > 0) {
    const shown = diff.uncommitted.slice(0, LIST_MAX).join(', ');
    const error = `Clearance reviews a commit range. Uncommitted or untracked files are outside it: ${shown}`;
    log(`✗ ${error}`);
    return finish({
      status: 'fail',
      summary: 'Uncommitted files are outside a Clearance review.',
      error,
      changed_files: diff.committed.length + diff.uncommitted.length,
    });
  }

  const cli = resolveCli(env, workDir);
  if (!cli) {
    const what = env.HARNESS_CLEARANCE_BIN
      ? `HARNESS_CLEARANCE_BIN=${env.HARNESS_CLEARANCE_BIN} is not an executable file`
      : 'clearance CLI not found on PATH';
    log(`✗ ${what}`);
    log(`  ${INSTALL_HELP}`);
    return finish({
      status: 'fail',
      summary: 'Clearance CLI not available.',
      error: `${what}. ${INSTALL_HELP}`,
      changed_files: diff.committed.length,
    });
  }

  const store = mainWorktree(workDir);
  const calls = [];
  const started = Date.now();
  const stdoutPath = path.join(outDir, '.stdout');

  const call = (args) => {
    // Clearance takes -C after the verb: `clearance context -C <path> --json`.
    // A leading -C exits 64 with Unknown option '-C'.
    const full = [args[0], '-C', store, ...args.slice(1)];
    calls.push(full);
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) return { code: null, timedOut: true, stdout: '', stderr: '', errorDoc: null };
    const ran = exec(cli, full, {
      cwd: workDir,
      env,
      timeoutMs: remaining,
      stdoutFile: stdoutPath,
      stderrFile: logPath,
    });
    const stdout = fs.existsSync(stdoutPath) ? fs.readFileSync(stdoutPath, 'utf8') : '';
    const stderr = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
    fs.rmSync(stdoutPath, { force: true });
    return { ...ran, stdout, stderr, errorDoc: parseError(stderr) };
  };

  const failCall = (which, ran) => {
    redactFile(logPath, env);
    const waited = waitsForPerson(`${ran.stdout}\n${ran.stderr}`);
    let error;
    if (ran.timedOut) error = `clearance ${which} timed out after ${Math.round(timeoutMs / 1000)}s (HARNESS_CLEARANCE_TIMEOUT_MS)`;
    else if (waited) {
      const recovery = ran.errorDoc && ran.errorDoc.recovery ? ` Run: ${ran.errorDoc.recovery}` : '';
      error = `Clearance is waiting for a person.${recovery}`.trim();
    } else if (ran.errorDoc) {
      const recovery = ran.errorDoc.recovery ? ` ${ran.errorDoc.recovery}` : '';
      error = `clearance ${which} failed (${ran.errorDoc.code}): ${firstLine(ran.errorDoc.message, 200)}.${recovery}`.trim();
    } else if (ran.error) error = `clearance ${which} failed: ${ran.error.message}`;
    else error = `clearance ${which} exited ${ran.code}`;
    log(`✗ ${error}`);
    return finish({
      status: 'fail',
      summary: `Clearance ${which} failed.`,
      error: redact(error, env),
      command: commandText(cli, calls),
      changed_files: diff.committed.length,
    });
  };

  const context = call(['context', '--json']);
  if (context.timedOut || waitsForPerson(`${context.stdout}\n${context.stderr}`) || context.code !== 0) {
    return failCall('context', context);
  }
  let contextJson;
  try {
    contextJson = JSON.parse(context.stdout);
  } catch {
    return failCall('context', { ...context, code: context.code ?? 1, errorDoc: context.errorDoc || { code: 'invalidOutput', message: 'context did not print JSON' } });
  }
  if (!contextJson || typeof contextJson !== 'object') {
    return failCall('context', { ...context, code: 1, errorDoc: { code: 'invalidOutput', message: 'context JSON is not an object' } });
  }

  const list = call(['list', '--json']);
  if (list.timedOut || waitsForPerson(`${list.stdout}\n${list.stderr}`) || list.code !== 0) return failCall('list', list);
  let listed;
  try {
    listed = reviewsFrom(JSON.parse(list.stdout));
  } catch {
    listed = null;
  }
  if (!listed) {
    return failCall('list', { ...list, code: 1, errorDoc: { code: 'invalidOutput', message: 'list did not print a JSON review list' } });
  }
  const matches = listed.filter((review) => {
    const range = rangeOf(review);
    return sameSha(range.base, base) && sameSha(range.head, head);
  });
  matches.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  if (!matches.length || !matches[0].id) {
    redactFile(logPath, env);
    const error = `No Clearance review covers ${base}..${head}. The stage reads the store and does not create a review.`;
    log(`✗ ${error}`);
    return finish({
      status: 'fail',
      summary: 'No Clearance review covers this commit range.',
      error,
      command: commandText(cli, calls),
      changed_files: diff.committed.length,
    });
  }

  const show = call(['show', String(matches[0].id), '--json']);
  if (show.timedOut || waitsForPerson(`${show.stdout}\n${show.stderr}`) || show.code !== 0) return failCall('show', show);
  let shown;
  try {
    shown = reviewFrom(JSON.parse(show.stdout));
  } catch {
    shown = null;
  }
  redactFile(logPath, env);
  if (!shown || !Array.isArray(shown.findings)) {
    const error = 'clearance show did not print a review with a findings array';
    log(`✗ ${error}`);
    if (show.stdout) fs.writeFileSync(reviewPath, redact(show.stdout, env));
    return finish({
      status: 'fail',
      summary: 'Clearance review JSON is incomplete.',
      error,
      incomplete: [error],
      command: commandText(cli, calls),
      changed_files: diff.committed.length,
    });
  }
  fs.writeFileSync(reviewPath, `${redact(JSON.stringify(shown, null, 2), env)}\n`);

  const declinedRaw = fs.existsSync(declinedPath) ? readJson(declinedPath) : undefined;
  const { declined, problems } = normalizeDeclined(declinedRaw);
  if (declinedRaw === null) problems.push(`${DECLINED_FILE} is not valid JSON`);
  warnings.push(...problems);
  const outcome = evaluate({ findings: shown.findings, gate, declined });
  if (outcome.unknownDeclined.length) {
    warnings.push(`${DECLINED_FILE} lists finding(s) this review does not report: ${outcome.unknownDeclined.join(', ')}`);
  }
  const safeFindings = JSON.parse(redact(JSON.stringify(outcome.findings), env));
  writeJson(path.join(outDir, 'findings.json'), safeFindings);

  const fail = outcome.blocking.length > 0;
  const parts = [`${outcome.findings.length} finding(s)`, `${outcome.blocking.length} blocking at ${gate} or above`];
  if (outcome.declinedAtGate.length) parts.push(`${outcome.declinedAtGate.length} declined`);
  const summary = `${parts.join(', ')}.`;
  if (fail) {
    log(`✗ ${summary}`);
    for (const row of outcome.blocking.slice(0, LIST_MAX)) {
      log(`  blocking ${row.id} [${row.severity}] ${row.location}: ${redact(row.title, env)}`);
    }
    log(`  Each blocking finding fails the stage until Clearance records it dismissed or applied, or it is declined with a reason in .har/artifacts/${STAGE_ID}/${DECLINED_FILE}`);
  } else {
    log(`✓ ${summary}`);
  }

  return finish({
    status: fail ? 'fail' : 'pass',
    summary,
    command: commandText(cli, calls),
    review_id: String(matches[0].id),
    changed_files: diff.committed.length,
    findings_count: outcome.findings.length,
    by_severity: outcome.bySeverity,
    blocking_count: outcome.blocking.length,
    blocking: outcome.blocking.slice(0, LIST_MAX).map((row) => ({
      id: row.id,
      severity: row.severity,
      location: row.location,
      title: row.title,
    })),
    declined_count: outcome.declinedAtGate.length,
    declined: outcome.declinedAtGate.map((row) => ({ id: row.id, reason: row.declined })),
    findingsList: outcome.findings,
  });
}

if (require.main === module) {
  const [command] = process.argv.slice(2);
  if (command !== 'run') {
    process.stderr.write('Usage: node stored-review.cjs run\n');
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
  rangeOf,
  reviewsFrom,
  normalizeSeverity,
  normalizeDeclined,
  evaluate,
  redact,
  resolveCli,
  mainWorktree,
  renderMarkdown,
  run,
};
