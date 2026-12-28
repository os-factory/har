'use strict';

const fs = require('fs');

/**
 * Turn a Qodo local-review result into the stage's JSON summary.
 * The shell script owns the CLI; this file only classifies the result.
 *
 * @param {{
 *   mode: 'skip' | 'empty' | 'review',
 *   report?: Record<string, unknown> | null,
 *   failOn?: string,
 *   qodoExit?: number,
 *   base?: string,
 *   effort?: string,
 *   agentId?: string | number | null,
 *   totalMs?: number,
 * }} input
 */
function summarize(input) {
  const agentId = agentIdValue(input.agentId);
  const totalMs = Number.isFinite(input.totalMs) ? input.totalMs : 0;
  const base = input.base || undefined;
  const effort = input.effort || undefined;
  const common = {
    stageId: 'local-review',
    kind: 'test',
    agent_id: agentId,
    total_ms: totalMs,
    base,
    effort,
    artifacts: [
      { path: '.har/artifacts/local-review', kind: 'directory' },
      { path: '.har/artifacts/local-review/review.json', kind: 'report' },
    ],
  };

  if (input.mode === 'skip') {
    return done(0, {
      ...common,
      status: 'pass',
      findings_count: 0,
      open_count: 0,
      blocking_count: 0,
      findings: [],
      skipped: true,
      reason: 'HARNESS_QODO_SKIP is set, so the diff was not sent to Qodo',
    });
  }

  if (input.mode === 'empty') {
    return done(0, {
      ...common,
      status: 'pass',
      findings_count: 0,
      open_count: 0,
      blocking_count: 0,
      findings: [],
      reason: 'nothing to review',
    });
  }

  const report = input.report;
  if (!report) {
    const exit = Number.isInteger(input.qodoExit) ? input.qodoExit : 0;
    return done(1, {
      ...common,
      status: 'error',
      findings_count: 0,
      open_count: 0,
      blocking_count: 0,
      findings: [],
      error: `qodo exited ${exit} without a JSON result. See .har/artifacts/local-review/review.log`,
    });
  }

  if (isOperationReceipt(report)) {
    return done(1, {
      ...common,
      status: 'error',
      findings_count: 0,
      open_count: 0,
      blocking_count: 0,
      findings: [],
      error: 'Qodo returned an operation receipt but no findings. See .har/artifacts/local-review/review.log',
    });
  }

  if (report.error != null) {
    return done(1, {
      ...common,
      status: 'error',
      findings_count: 0,
      open_count: 0,
      blocking_count: 0,
      findings: [],
      error: errorText(report.error),
    });
  }

  if (!Array.isArray(report.findings)) {
    return done(1, {
      ...common,
      status: 'error',
      findings_count: 0,
      open_count: 0,
      blocking_count: 0,
      findings: [],
      error: 'Qodo result has no findings array. See .har/artifacts/local-review/review.json',
    });
  }

  const policy = failPolicy(input.failOn);
  const openIds = openIdSet(report.finding_state);
  const findings = report.findings.filter((item) => item && typeof item === 'object');
  const open = findings.filter((finding) => isOpen(finding, openIds));
  const blocking = open.filter((finding) => isBlocking(finding, policy));
  const incomplete = isIncomplete(report);
  const comment = commentText(report.review_agent_comment);

  const body = {
    ...common,
    status: incomplete ? 'error' : blocking.length > 0 ? 'fail' : 'pass',
    findings_count: findings.length,
    open_count: open.length,
    blocking_count: blocking.length,
    findings: open.slice(0, 50).map(presentFinding),
    comment,
  };
  if (incomplete) {
    body.error = 'Qodo review coverage is incomplete. See .har/artifacts/local-review/review.json';
  } else if (blocking.length > 0) {
    body.reason = `${blocking.length} blocking finding(s)`;
  }
  return done(body.status === 'pass' ? 0 : 1, body);
}

function done(exitCode, body) {
  for (const key of Object.keys(body)) {
    if (body[key] === undefined) delete body[key];
  }
  return { exitCode, body };
}

function agentIdValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) return Number(value);
  return value ?? null;
}

function failPolicy(failOn) {
  const raw = (failOn || 'action_required').trim();
  if (raw === 'none') return { none: true, any: false, levels: new Set() };
  if (raw === 'any') return { none: false, any: true, levels: new Set() };
  return {
    none: false,
    any: false,
    levels: new Set(
      raw
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean),
    ),
  };
}

function bucketIds(bucket) {
  if (!Array.isArray(bucket)) return [];
  const ids = [];
  for (const item of bucket) {
    if (typeof item === 'string' && item) ids.push(item);
    else if (item && typeof item === 'object' && typeof item.id === 'string' && item.id) ids.push(item.id);
  }
  return ids;
}

/** null means the result did not say which findings are still open, so all of them are. */
function openIdSet(state) {
  if (!state || typeof state !== 'object') return null;
  if (state.introduced === undefined && state.still_open === undefined) return null;
  return new Set([...bucketIds(state.introduced), ...bucketIds(state.still_open)]);
}

function isOpen(finding, openIds) {
  if (!openIds) return true;
  const id = finding.id;
  if (typeof id !== 'string' || !id) return true;
  return openIds.has(id);
}

function isBlocking(finding, policy) {
  if (policy.none) return false;
  if (policy.any) return true;
  return typeof finding.action_level === 'string' && policy.levels.has(finding.action_level);
}

function isIncomplete(report) {
  const state = report.finding_state;
  const coverage = report.meta && typeof report.meta === 'object' ? report.meta.coverage : undefined;
  return Boolean(
    (state && typeof state === 'object' && state.complete === false) ||
      (coverage && typeof coverage === 'object' && coverage.complete === false),
  );
}

function presentFinding(finding) {
  const location = finding.location && typeof finding.location === 'object' ? finding.location : {};
  const presented = {
    id: typeof finding.id === 'string' ? finding.id : undefined,
    title: typeof finding.title === 'string' ? finding.title : undefined,
    category: typeof finding.category === 'string' ? finding.category : undefined,
    action_level: typeof finding.action_level === 'string' ? finding.action_level : undefined,
    file: typeof location.file_path === 'string' ? location.file_path : undefined,
    line: Number.isInteger(location.start_line) ? location.start_line : undefined,
  };
  for (const key of Object.keys(presented)) {
    if (presented[key] === undefined) delete presented[key];
  }
  return presented;
}

function commentText(value) {
  if (typeof value !== 'string' || !value) return undefined;
  return value.length > 2000 ? `${value.slice(0, 2000)}...` : value;
}

function errorText(error) {
  if (typeof error === 'string' && error) return error;
  if (!error || typeof error !== 'object') return 'Qodo review failed';
  const message =
    typeof error.message === 'string' && error.message
      ? error.message
      : typeof error.code === 'string' && error.code
        ? error.code
        : 'Qodo review failed';
  const hint = typeof error.hint === 'string' && error.hint ? ` ${error.hint}` : '';
  return `${message}${hint}`;
}

function parseReport(text) {
  const trimmed = String(text).replace(/^\uFEFF/, '').trim();
  if (!trimmed) return null;
  const parsed = tryObject(trimmed);
  if (parsed) return parsed;
  const start = trimmed.lastIndexOf('\n{');
  if (start >= 0) return tryObject(trimmed.slice(start + 1));
  return null;
}

function tryObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function readReport(file) {
  if (!file) return null;
  try {
    return parseReport(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isOperationReceipt(report) {
  return Boolean(report && typeof report.operation_id === 'string' && !Array.isArray(report.findings));
}

function pollInterval(report) {
  const interval = report && Number(report.poll_interval);
  if (Number.isFinite(interval) && interval > 0) return Math.ceil(interval);
  const retry = report && Number(report.retry_after);
  if (Number.isFinite(retry) && retry > 0) return Math.ceil(retry);
  return 15;
}

function main() {
  const mode = process.env.QODO_MODE || 'review';
  const report = mode === 'review' ? readReport(process.env.QODO_RAW || '') : null;
  const qodoExit = Number(process.env.QODO_EXIT);
  const result = summarize({
    mode: mode === 'skip' || mode === 'empty' ? mode : 'review',
    report,
    failOn: process.env.HARNESS_QODO_FAIL_ON,
    qodoExit: Number.isInteger(qodoExit) ? qodoExit : 0,
    base: process.env.QODO_BASE || undefined,
    effort: process.env.QODO_EFFORT || undefined,
    agentId: process.env.AGENT_ID,
    totalMs: Number(process.env.TOTAL_MS || 0),
  });
  process.stdout.write(`${JSON.stringify(result.body, null, 2)}\n`);
  process.exit(result.exitCode);
}

module.exports = {
  summarize,
  parseReport,
  readReport,
  isOperationReceipt,
  pollInterval,
};

if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd === 'receipt') {
    process.exit(isOperationReceipt(readReport(process.argv[3])) ? 0 : 1);
  }
  if (cmd === 'interval') {
    process.stdout.write(String(pollInterval(readReport(process.argv[3]))));
    process.exit(0);
  }
  main();
}
