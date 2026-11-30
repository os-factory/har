#!/usr/bin/env node
/*
 * HAR ticket-review stage logic (installed by `har env add-plugin ticket-review`).
 *
 * The shell wrapper (ticket-review.sh) runs `node ticket-review.cjs run [flags]`.
 * Plain CommonJS, no dependencies: it runs on any Node >= 18 without an install
 * step, and exports its pure helpers for tests.
 *
 * HAR never calls a model. Rules read criteria a ticket states explicitly; when
 * it states none, the coding agent already in the session drafts them. The agent
 * also judges each criterion; this stage records that, checks the evidence, and
 * renders the report.
 *
 * Files, per slot, under <work dir>/.har/<artifactsDir>/ticket-review/:
 *   ticket.md       the ticket text (written by the stage, or by the agent for
 *                   trackers the stage cannot read)
 *   criteria.json   the acceptance criteria, their source, and the lock
 *   assessment.json the agent's result + evidence per criterion
 *   report.json     everything, for the agent and the evidence pipeline
 *   report.md       a short table for the PR description
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const STAGE_ID = 'ticket-review';
const RESULTS = ['met', 'partial', 'not_met', 'not_verifiable'];
const CONFIRM_MODES = ['ask', 'none', 'required'];
const CHECKABLE = new Set(['file', 'test', 'stage']);
const TITLE_MAX = 60;
// Written by installs (e.g. launch's npm install), so they alone don't mean coding started.
const LOCKFILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'bun.lock',
  'Gemfile.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'Cargo.lock', 'go.sum', 'composer.lock',
]);

const RESULT_LABELS = {
  met: '✅ Met',
  partial: '🟡 Partial',
  not_met: '❌ Not met',
  not_verifiable: '⚪ Not verifiable',
  unassessed: '❔ Not assessed',
  unverified: '⚠️ Met, unverified',
};

// ── Extraction (rules only) ───────────────────────────────────────────────────

const HEADING_RE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const LIST_ITEM_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[( |x|X)\]\s+)?(.*)$/;
const TASK_ITEM_RE = /^(\s*)[-*+]\s+\[( |x|X)\]\s+(.*)$/;
const AC_TITLE_RE = /^(?:acceptance\s+criteria|definition\s+of\s+done|AC)\s*:?\s*$/i;
const AC_SECTION_RE = /acceptance\s+criteria|definition\s+of\s+done|^AC$/i;

/** Drop the parts of a ticket body that are not requirements. */
function cleanBody(markdown) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let inFence = false;
  let inCollapsible = false;
  let inComment = false;
  lines.forEach((raw, i) => {
    const trimmed = raw.trim();
    const blank = () => out.push({ text: '', line: i + 1 });
    if (inComment) {
      if (trimmed.includes('-->')) inComment = false;
      return blank();
    }
    if (trimmed.startsWith('<!--')) {
      if (!trimmed.includes('-->')) inComment = true;
      return blank();
    }
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      return blank();
    }
    // Collapsible sections ("+++ Agent notes" … "+++", Linear also uses ">>>").
    if (/^(\+\+\+|>>>)/.test(trimmed)) {
      inCollapsible = !inCollapsible;
      return blank();
    }
    if (inFence || inCollapsible) return blank();
    // Struck-through lines are scope removed from the ticket.
    if (/^(?:[-*+]\s+|\d+[.)]\s+|#+\s+)?~~.*~~\s*$/.test(trimmed)) return blank();
    out.push({ text: raw, line: i + 1 });
  });
  return out;
}

function normalizeText(text) {
  return text.replace(/\s+/g, ' ').replace(/^\*\*(.*)\*\*$/, '$1').trim();
}

/** A heading, a bold-only line, or a bare "Acceptance criteria:" line. */
function sectionTitle(text) {
  const trimmed = text.trim();
  const heading = HEADING_RE.exec(trimmed);
  if (heading) return { level: heading[1].length, title: heading[2].trim() };
  const bold = /^\*\*(.+?)\*\*:?\s*$/.exec(trimmed);
  if (bold) return { level: 7, title: bold[1].trim() };
  if (AC_TITLE_RE.test(trimmed)) return { level: 7, title: trimmed.replace(/:$/, '') };
  return undefined;
}

/** List items, with nested items and wrapped lines folded into their top-level parent. */
function collectListItems(lines, matcher) {
  const items = [];
  let baseIndent;
  let current;
  for (const { text, line } of lines) {
    if (!text.trim()) {
      current = undefined;
      continue;
    }
    const m = matcher.exec(text);
    if (m) {
      const indent = m[1].length;
      if (baseIndent === undefined || indent < baseIndent) baseIndent = indent;
      if (indent > baseIndent && current) {
        current.text = `${current.text}; ${normalizeText(m[3])}`;
        continue;
      }
      current = { text: normalizeText(m[3]), line, checked: m[2] ? m[2].toLowerCase() === 'x' : undefined };
      items.push(current);
      continue;
    }
    if (current && /^\s+\S/.test(text)) current.text = `${current.text} ${normalizeText(text)}`;
    else current = undefined;
  }
  return items.filter((item) => item.text.length > 0);
}

function findCriteriaSection(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    const opened = sectionTitle(lines[i].text);
    if (!opened || !AC_SECTION_RE.test(opened.title)) continue;
    const body = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = sectionTitle(lines[j].text);
      if (next && next.level <= opened.level) break;
      body.push(lines[j]);
    }
    return { title: opened.title, lines: body };
  }
  return undefined;
}

/**
 * Criteria the ticket states explicitly: an "Acceptance criteria" section,
 * else a task list. Returns mode 'none' when the ticket states none — the
 * agent drafts them then; rules do not guess.
 */
function extractCriteria(markdown) {
  const lines = cleanBody(markdown);
  const build = (items, kind, section) =>
    items.map((item, index) => ({
      id: `AC-${index + 1}`,
      text: item.text,
      source: 'ticket',
      ...(item.checked !== undefined ? { checkedInTicket: item.checked } : {}),
      origin: { kind, ...(section ? { section } : {}), line: item.line },
    }));

  const section = findCriteriaSection(lines);
  if (section) {
    const items = collectListItems(section.lines, LIST_ITEM_RE);
    if (items.length > 0) {
      return { mode: 'ticket-section', criteria: build(items, 'section', section.title) };
    }
  }
  const tasks = collectListItems(lines, TASK_ITEM_RE);
  if (tasks.length > 0) return { mode: 'ticket-task-list', criteria: build(tasks, 'task-list') };
  return { mode: 'none', criteria: [] };
}

// ── Criteria lifecycle ────────────────────────────────────────────────────────

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

/** Hash of what the criteria say (ids + text), so formatting edits don't count as changes. */
function criteriaHash(criteria) {
  return sha256(JSON.stringify(criteria.map((c) => [c.id, normalizeText(String(c.text || ''))])));
}

function normalizeCriteria(list) {
  return (Array.isArray(list) ? list : [])
    .map((item) => (typeof item === 'string' ? { text: item } : item || {}))
    .filter((item) => typeof item.text === 'string' && item.text.trim())
    .map((item, i) => ({
      ...item,
      id: item.id || `AC-${i + 1}`,
      text: item.text.trim(),
      source: ['ticket', 'agent', 'human'].includes(item.source) ? item.source : 'agent',
    }));
}

/**
 * Lock the criteria the first time they are seen, and report later changes.
 * Mutates doc.lock; returns the facts the report needs.
 */
function applyLock(doc, { now, head, codeChanged }) {
  const hash = criteriaHash(doc.criteria);
  if (!doc.lock) {
    doc.lock = { hash, at: now, head, codeChangedBeforeLock: Boolean(codeChanged) };
    return { lockedNow: true, changedAfterLock: false };
  }
  return { lockedNow: false, changedAfterLock: doc.lock.hash !== hash };
}

/** Agent-drafted criteria that still need the user's confirmation. */
function unconfirmedDrafts(doc) {
  if (doc.confirmedAt) return [];
  return doc.criteria.filter((c) => c.source === 'agent').map((c) => c.id);
}

function shortTitle(text) {
  const clean = normalizeText(String(text)).replace(/[`*_]/g, '');
  if (clean.length <= TITLE_MAX) return clean;
  const cut = clean.slice(0, TITLE_MAX);
  const space = cut.lastIndexOf(' ');
  return `${(space > 30 ? cut.slice(0, space) : cut).replace(/[,.;:]$/, '')}…`;
}

// ── Assessment and evidence ───────────────────────────────────────────────────

function skeletonAssessment(criteria) {
  const out = {
    $comment:
      'One entry per criterion. result: met | partial | not_met | not_verifiable. ' +
      'title: a few words for the PR table. evidence: "src/a.ts:10-40", "test: tests/a.test.ts › case", ' +
      '"stage: unit-tests". notes: why — required for anything but met.',
    criteria: {},
  };
  for (const c of criteria) out.criteria[c.id] = { result: null, title: '', evidence: [], notes: '' };
  return out;
}

const TEST_SEPARATOR_RE = /\s+›\s+|\s+>\s+|::|#/;
const LOOKS_LIKE_PATH_RE = /^[\w./@-]+\.[\w]+$/;

/** "tests/a.test.ts › suite › case" → { path, name }; "case" → { name }. */
function parseTestRef(ref) {
  const text = String(ref || '').trim();
  const sep = TEST_SEPARATOR_RE.exec(text);
  const head = sep ? text.slice(0, sep.index).trim() : text;
  const tail = sep ? text.slice(sep.index + sep[0].length).trim() : '';
  if ((LOOKS_LIKE_PATH_RE.test(head) && head.includes('/')) || /\.(test|spec)\.\w+$/.test(head)) {
    return { path: head, ...(tail ? { name: tail } : {}) };
  }
  return { name: text };
}

/** The innermost test title: "suite › case" → "case". */
function testLeafName(name) {
  const parts = String(name).split(/\s+›\s+|\s+>\s+/);
  return parts[parts.length - 1].trim();
}

function typedEvidence(type, ref, extra = {}) {
  if (type === 'file') return { type, ref, path: extra.path || ref.split(':')[0] };
  if (type === 'test') {
    return {
      type,
      ref,
      ...parseTestRef(ref),
      ...(extra.path ? { path: extra.path } : {}),
      ...(extra.name ? { name: extra.name } : {}),
    };
  }
  if (type === 'stage') return { type, ref, id: extra.id || ref };
  return { type, ref };
}

/** Normalise an evidence entry (string or object) to { type, ref, path?, name?, id? }. */
function normalizeEvidence(entry) {
  if (typeof entry === 'string') {
    const s = entry.trim();
    const typed = /^(file|test|stage|commit|note)\s*:\s*(.+)$/i.exec(s);
    if (typed) return typedEvidence(typed[1].toLowerCase(), typed[2].trim());
    if (/^[\w./@-]+\.[\w]+(?::[\d,-]+)?$/.test(s)) return typedEvidence('file', s);
    return { type: 'note', ref: s };
  }
  if (entry && typeof entry === 'object') {
    const type = String(entry.type || (entry.path ? 'file' : 'note')).toLowerCase();
    if (type === 'file') {
      const ref = String(entry.ref || entry.path || '');
      const lines = entry.lines ? `:${entry.lines}` : '';
      return typedEvidence('file', `${entry.path || ref}${lines}`, { path: entry.path });
    }
    if (type === 'test') {
      const ref = String(entry.ref || [entry.path, entry.name].filter(Boolean).join(' › '));
      return typedEvidence('test', ref, { path: entry.path, name: entry.name });
    }
    if (type === 'stage') {
      const id = String(entry.id || entry.ref || entry.name || '');
      return typedEvidence('stage', id, { id });
    }
    return { type, ref: String(entry.ref || entry.name || entry.id || '') };
  }
  return { type: 'note', ref: String(entry) };
}

/**
 * Merge criteria + assessment + checks into the report model.
 * Checkers are injected (tests pass fakes): fileExists, fileChangedAfter(path) →
 * bool (changed after the assessment was written), checkTest(ev), checkStage(id).
 */
function buildReport(input) {
  const changed = new Set(input.changedFiles || []);
  const fileExists = input.fileExists || (() => true);
  const fileChangedAfter = input.fileChangedAfter || (() => false);
  const { checkTest, checkStage } = input;
  const entries = (input.assessment && input.assessment.criteria) || {};
  const criteria = input.criteria || [];

  const rows = criteria.map((criterion) => {
    const raw = entries[criterion.id] || {};
    const result = RESULTS.includes(raw.result) ? raw.result : 'unassessed';
    const evidence = (Array.isArray(raw.evidence) ? raw.evidence : []).map(normalizeEvidence);
    const notes = typeof raw.notes === 'string' ? raw.notes.trim() : '';
    const warnings = [];
    if (raw.result != null && !RESULTS.includes(raw.result)) {
      warnings.push(`unknown result "${raw.result}" (use ${RESULTS.join(' | ')})`);
    }
    if ((result === 'met' || result === 'partial') && evidence.length === 0) warnings.push(`${result} without evidence`);
    if (result !== 'met' && result !== 'unassessed' && !notes) warnings.push(`${result} without notes explaining why`);

    for (const ev of evidence) {
      if (ev.type === 'file' && ev.path) {
        if (!fileExists(ev.path)) warnings.push(`evidence file not found: ${ev.path}`);
        else if (changed.size > 0 && !changed.has(ev.path)) warnings.push(`evidence file not changed in this session: ${ev.path}`);
        else ev.check = 'ok';
      } else if (ev.type === 'test' && checkTest) {
        const res = checkTest(ev);
        if (res.ok) {
          ev.check = 'ok';
          if (res.path && !ev.path) ev.path = res.path;
        } else warnings.push(res.reason);
      } else if (ev.type === 'stage' && checkStage) {
        const res = checkStage(ev.id);
        if (res.ok) {
          ev.check = 'ok';
          ev.source = res.source;
        } else warnings.push(res.reason);
      }
      if ((ev.type === 'file' || ev.type === 'test') && ev.path && ev.check === 'ok' && fileChangedAfter(ev.path)) {
        ev.stale = true;
        warnings.push(`${ev.path} changed after the assessment was written`);
      }
    }

    const unverified =
      result === 'met' &&
      evidence.some((ev) => CHECKABLE.has(ev.type)) &&
      !evidence.some((ev) => ev.check === 'ok');
    return {
      id: criterion.id,
      title: (typeof raw.title === 'string' && raw.title.trim()) || criterion.title || shortTitle(criterion.text),
      text: criterion.text,
      source: criterion.source,
      result,
      ...(unverified ? { unverified: true } : {}),
      evidence,
      notes,
      warnings,
    };
  });

  const counts = { met: 0, partial: 0, not_met: 0, not_verifiable: 0, unassessed: 0 };
  for (const row of rows) counts[row.result] += 1;

  const blocking = rows
    .filter(
      (row) =>
        row.result === 'not_met' ||
        row.result === 'partial' ||
        row.result === 'unassessed' ||
        (row.result === 'met' && (row.evidence.length === 0 || row.unverified)),
    )
    .map((row) => row.id);

  const confirm = CONFIRM_MODES.includes(input.confirm) ? input.confirm : 'ask';
  const unconfirmed = input.unconfirmed || [];
  const problems = [];
  if (input.state && input.state !== 'ready') problems.push(input.state);
  if (input.changedAfterLock) problems.push('criteria-changed-after-lock');
  if (input.ticketChanged) problems.push('ticket-changed');
  const failStrict = Boolean(input.strict) && (blocking.length > 0 || problems.length > 0);
  const failConfirm = confirm === 'required' && unconfirmed.length > 0;

  return {
    version: 2,
    generatedAt: input.now || new Date().toISOString(),
    ticket: input.ticket,
    state: input.state || 'ready',
    extraction: input.extraction,
    lock: input.lock || null,
    changedAfterLock: Boolean(input.changedAfterLock),
    ticketChanged: Boolean(input.ticketChanged),
    confirm,
    confirmedAt: input.confirmedAt || null,
    unconfirmed,
    base: input.base,
    head: input.head,
    changedFiles: [...changed],
    strict: Boolean(input.strict),
    status: failStrict || failConfirm ? 'fail' : 'pass',
    counts,
    total: rows.length,
    blocking,
    problems,
    unknownAssessmentIds: Object.keys(entries).filter((id) => !criteria.some((c) => c.id === id)),
    criteria: rows,
  };
}

// ── Rendering: a short table for the PR description ──────────────────────────

function cell(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim();
}

function rowLabel(row) {
  return row.unverified ? RESULT_LABELS.unverified : RESULT_LABELS[row.result];
}

function rowWhy(row) {
  if (row.result === 'unassessed') return 'Not assessed yet';
  if (row.unverified) return 'Evidence could not be confirmed';
  if (row.result === 'met') return '';
  return row.notes || '—';
}

function renderMarkdown(report) {
  const t = report.ticket || {};
  const c = report.counts;
  const out = [`## Ticket review: ${c.met - report.criteria.filter((r) => r.unverified).length}/${report.total} met`, ''];
  if (t.url) out.push(`[${cell(t.title || t.url)}](${t.url})`, '');

  if (report.total === 0) {
    out.push(
      report.state === 'needs-ticket'
        ? '_The ticket text is not available yet._'
        : '_No acceptance criteria yet._',
    );
    return `${out.join('\n')}\n`;
  }

  out.push('| AC | What | Result | Why |', '|----|------|--------|-----|');
  for (const row of report.criteria) {
    out.push(`| ${row.id} | ${cell(row.title)} | ${rowLabel(row)} | ${cell(rowWhy(row))} |`);
  }

  const notes = [];
  if (report.unconfirmed.length > 0) {
    notes.push(`${report.unconfirmed.join(', ')} drafted by the agent from the ticket, not confirmed by a person.`);
  } else if (report.criteria.some((r) => r.source === 'agent')) {
    notes.push('Criteria drafted by the agent from the ticket and confirmed.');
  }
  if (report.changedAfterLock) notes.push('The criteria were edited after they were first locked.');
  if (report.lock && report.lock.codeChangedBeforeLock) notes.push('The criteria were set after coding had started.');
  if (report.ticketChanged) notes.push('The ticket changed after the criteria were taken from it.');
  if (notes.length > 0) out.push('', ...notes.map((n) => `_${n}_`));
  return `${out.join('\n')}\n`;
}

// ── Sources ───────────────────────────────────────────────────────────────────

function parseGithubIssueUrl(url) {
  const m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/(issues|pull)\/(\d+)/.exec(url || '');
  return m ? { owner: m[1], repo: m[2], kind: m[3], number: Number(m[4]) } : undefined;
}

function fetchGithubTicket(url, exec = execFileSync) {
  const ref = parseGithubIssueUrl(url);
  if (!ref) throw new Error(`not a GitHub issue URL: ${url}`);
  const sub = ref.kind === 'pull' ? 'pr' : 'issue';
  const raw = exec(
    'gh',
    [sub, 'view', String(ref.number), '--repo', `${ref.owner}/${ref.repo}`, '--json', 'title,body,url'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const parsed = JSON.parse(raw);
  return { source: 'github', url, title: parsed.title, body: parsed.body || '' };
}

/** "# Title\n\nbody" → { title, body } (ticket.md written by the agent). */
function parseTicketFile(content) {
  const text = String(content || '');
  const m = /^\s*#\s+(.+)\n/.exec(text);
  return m ? { title: m[1].trim(), body: text.slice(m[0].length) } : { title: undefined, body: text };
}

// ── IO helpers ────────────────────────────────────────────────────────────────

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function git(workDir, args) {
  try {
    return execFileSync('git', args, { cwd: workDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function resolveBase(workDir, harnessDir, agentId) {
  const slot = readJson(path.join(harnessDir, 'slots', `agent-${agentId}.json`));
  if (slot && slot.baseCommit) return slot.baseCommit;
  for (const ref of ['origin/HEAD', 'origin/main', 'main']) {
    const base = git(workDir, ['merge-base', 'HEAD', ref]);
    if (base) return base;
  }
  return '';
}

/** Files this session changed: committed since base, uncommitted, untracked — minus .har/. */
function changedFiles(workDir, base) {
  const files = new Set();
  const add = (out) => out.split('\n').map((s) => s.trim()).filter(Boolean).forEach((f) => files.add(f));
  if (base) add(git(workDir, ['diff', '--name-only', `${base}...HEAD`]));
  add(git(workDir, ['diff', '--name-only', 'HEAD']));
  add(git(workDir, ['ls-files', '--others', '--exclude-standard']));
  return [...files].filter((f) => !f.startsWith('.har/'));
}

function mtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Check a test reference against the work dir: file exists and contains the title. */
function makeTestChecker(workDir) {
  return (ev) => {
    const leaf = ev.name ? testLeafName(ev.name) : '';
    if (ev.path) {
      const abs = path.join(workDir, ev.path);
      if (!fs.existsSync(abs)) return { ok: false, reason: `test file not found: ${ev.path}` };
      if (leaf && !fs.readFileSync(abs, 'utf8').includes(leaf)) {
        return { ok: false, reason: `test "${leaf}" not found in ${ev.path}` };
      }
      return { ok: true };
    }
    if (!leaf) return { ok: false, reason: `test evidence has no file or name: ${ev.ref}` };
    const hits = git(workDir, ['grep', '-l', '-F', '--', leaf]).split('\n').filter(Boolean);
    if (hits.length === 0) return { ok: false, reason: `test not found in the repo: "${leaf}"` };
    return { ok: true, path: hits[0] };
  };
}

/**
 * This slot's run records, newest first. They normally live in the main
 * checkout's .har/runs/, but a har command run from inside a worktree without
 * --repo writes them to the worktree's own .har/runs/ — read both.
 */
function listRunRecords(runsDirs, agentId) {
  const entries = [];
  for (const runsDir of [...new Set(runsDirs.map((d) => path.resolve(d)))]) {
    let days = [];
    try {
      days = fs.readdirSync(runsDir).sort().reverse().slice(0, 7);
    } catch {
      continue;
    }
    for (const day of days) {
      let names = [];
      try {
        names = fs.readdirSync(path.join(runsDir, day));
      } catch {
        continue;
      }
      for (const name of names) {
        if (name.endsWith(`_agent-${agentId}.json`)) entries.push({ key: `${day}/${name}`, file: path.join(runsDir, day, name), runsDir });
      }
    }
  }
  return entries.sort((a, b) => (a.key < b.key ? 1 : -1));
}

/**
 * A stage reference must be registered and have passed — earlier in this
 * verify (HAR_VERIFY_RESULTS) or in its latest run in this slot's session.
 */
function makeStageChecker({ harnessDir, agentId, workDir, env }) {
  const registry = readJson(path.join(harnessDir, 'stages.json')) || {};
  const stageIds = new Set((registry.stages || []).map((st) => st.id));
  let current = [];
  try {
    current = JSON.parse(env.HAR_VERIFY_RESULTS || '[]');
  } catch {
    current = [];
  }
  const slot = readJson(path.join(harnessDir, 'slots', `agent-${agentId}.json`)) || {};
  const since = slot.createdAt || '';
  let records;
  const lastRun = (id) => {
    records = records || listRunRecords([path.join(harnessDir, 'runs'), path.join(workDir, '.har', 'runs')], agentId);
    for (const { file, runsDir } of records) {
      const rec = readJson(file);
      if (!rec || (rec.workDir && path.resolve(rec.workDir) !== path.resolve(workDir))) continue;
      if (since && rec.startedAt && rec.startedAt < since) continue;
      const source = path.join('runs', path.relative(runsDir, file));
      if (rec.stageId === id) return { pass: rec.status === 'pass', source };
      const steps = rec.result && Array.isArray(rec.result.stages) ? rec.result.stages : [];
      const step = rec.stageId === 'verify' ? steps.find((st) => st.name === id) : undefined;
      if (step) return { pass: Boolean(step.pass), source };
    }
    return undefined;
  };
  return (id) => {
    if (id === STAGE_ID) return { ok: false, reason: 'ticket-review cannot be evidence for itself' };
    if (!stageIds.has(id)) return { ok: false, reason: `unknown stage: ${id} (not in .har/stages.json)` };
    const now = current.find((st) => st.name === id);
    if (now) {
      return now.pass ? { ok: true, source: 'this verify' } : { ok: false, reason: `stage ${id} failed in this verify` };
    }
    const prev = lastRun(id);
    if (!prev) return { ok: false, reason: `stage ${id} has not run in this session` };
    return prev.pass
      ? { ok: true, source: prev.source }
      : { ok: false, reason: `stage ${id} failed in its last run (${prev.source})` };
  };
}

function log(message) {
  process.stderr.write(`==> [ticket-review] ${message}\n`);
}

// ── Stage run ─────────────────────────────────────────────────────────────────

/**
 * Get the ticket text: GitHub via gh, a manual file, or ticket.md the agent
 * saved for trackers the stage cannot read. Returns undefined when unbound.
 */
function readTicket({ env, workDir, outDir, exec }) {
  const ticketFile = path.join(outDir, 'ticket.md');
  if (env.TICKET_REVIEW_CRITERIA_FILE) {
    const file = path.resolve(workDir, env.TICKET_REVIEW_CRITERIA_FILE);
    if (!fs.existsSync(file)) throw new Error(`TICKET_REVIEW_CRITERIA_FILE not found: ${file}`);
    return { source: 'manual', url: `file:${file}`, title: path.basename(file), body: fs.readFileSync(file, 'utf8'), file };
  }
  const url = env.HAR_WORK_URL || '';
  if (!url) return undefined;
  if (parseGithubIssueUrl(url)) {
    const ticket = fetchGithubTicket(url, exec);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(ticketFile, `# ${ticket.title || url}\n\n${ticket.body}\n`);
    return ticket;
  }
  // Linear, Jira, …: the agent fetches the ticket with its own connector.
  if (!fs.existsSync(ticketFile)) return { source: env.HAR_WORK_SOURCE || 'tracker', url, missing: true };
  const parsed = parseTicketFile(fs.readFileSync(ticketFile, 'utf8'));
  return { source: env.HAR_WORK_SOURCE || 'tracker', url, title: parsed.title || env.HAR_WORK_TITLE, body: parsed.body, agentFetched: true };
}

function parseArgs(argv) {
  return { refresh: argv.includes('--refresh'), confirm: argv.includes('--confirm') };
}

function run(argv, env = process.env, deps = {}) {
  const flags = parseArgs(argv);
  const now = (deps.now || (() => new Date().toISOString()))();
  const agentId = env.AGENT_ID;
  const workDir = env.WORK_DIR || process.cwd();
  const harnessDir = env.HAR_HARNESS_DIR || path.join(process.cwd(), '.har');
  const registry = readJson(path.join(harnessDir, 'stages.json')) || {};
  const outDir = path.join(workDir, '.har', registry.artifactsDir || 'artifacts', STAGE_ID);
  const rel = (file) => path.relative(workDir, file);
  const files = {
    ticket: path.join(outDir, 'ticket.md'),
    criteria: path.join(outDir, 'criteria.json'),
    assessment: path.join(outDir, 'assessment.json'),
    reportJson: path.join(outDir, 'report.json'),
    reportMd: path.join(outDir, 'report.md'),
  };
  const strict = /^(1|true|yes|on)$/i.test(env.TICKET_REVIEW_STRICT || '');
  const confirmMode = CONFIRM_MODES.includes(env.TICKET_REVIEW_CONFIRM) ? env.TICKET_REVIEW_CONFIRM : 'ask';
  const runStage = `har env run-stage ${agentId || '<id>'} ${STAGE_ID}`;
  const actions = [];
  const result = { status: 'pass', stageId: STAGE_ID, kind: 'custom', data: {} };
  const finish = (data, status) => {
    result.data = { ...data, actions };
    if (status) result.status = status;
    for (const action of actions) log(`→ ${action}`);
    return result;
  };

  // 1. The ticket.
  let ticket;
  try {
    ticket = readTicket({ env, workDir, outDir, exec: deps.exec || execFileSync });
  } catch (error) {
    const stored = readJson(files.criteria);
    if (stored && stored.ticket && Array.isArray(stored.criteria) && stored.criteria.length > 0) {
      // Offline or gh logged out: keep reviewing against the criteria already taken.
      log(`⚠ could not re-read the ticket (${error.message}); using the stored criteria.`);
      ticket = { ...stored.ticket, unreadable: true };
    } else {
      log(`✗ could not read the ticket: ${error.message}`);
      actions.push(`Check gh is installed and logged in (gh auth status), then re-run: ${runStage}`);
      result.error = `ticket fetch failed: ${error.message}`;
      return finish({ skipped: true, reason: 'ticket-unreadable' }, strict ? 'fail' : 'pass');
    }
  }
  if (!ticket) {
    log('No ticket bound to this slot — skipping. Bind one with: har env work-bind --work-id <id> --work-url <url>');
    return finish({ skipped: true, reason: 'no-ticket' });
  }
  if (ticket.missing) {
    log(`The ticket ${ticket.url} is in a tracker this stage cannot read.`);
    actions.push(
      `Fetch ${ticket.url} with your tracker tool (e.g. its MCP connector) and save "# <title>" plus its description to ${rel(files.ticket)}, then run: ${runStage}`,
    );
    const empty = buildReport({ criteria: [], ticket: { source: ticket.source, url: ticket.url }, state: 'needs-ticket', strict, confirm: confirmMode, now });
    writeReport(files, empty);
    return finish({ state: 'needs-ticket', ticket: rel(files.ticket) }, empty.status);
  }
  const ticketHash = ticket.unreadable ? ticket.hash : sha256(ticket.body);

  // 2. The criteria.
  let doc = readJson(files.criteria);
  const sameTicket = doc && doc.ticket && doc.ticket.url === ticket.url;
  if (!doc || !sameTicket || (flags.refresh && !ticket.unreadable)) {
    const extracted = extractCriteria(ticket.body);
    doc = {
      version: 2,
      ticket: { source: ticket.source, url: ticket.url, title: ticket.title, hash: ticketHash },
      extraction: extracted.mode === 'none' ? 'agent' : extracted.mode,
      criteria: extracted.criteria,
      confirmedAt: null,
      lock: null,
    };
    if (extracted.mode !== 'none') {
      log(`Took ${extracted.criteria.length} criteria from the ticket (${extracted.mode}) → ${rel(files.criteria)}`);
    }
  }
  doc.criteria = normalizeCriteria(doc.criteria);
  const ticketChanged = Boolean(doc.ticket.hash && doc.ticket.hash !== ticketHash);

  const base = resolveBase(workDir, harnessDir, agentId);
  const changed = changedFiles(workDir, base);
  const head = git(workDir, ['rev-parse', 'HEAD']);

  if (flags.confirm) {
    if (doc.criteria.length === 0) log('Nothing to confirm yet — draft the criteria first.');
    else {
      doc.confirmedAt = now;
      // The confirmed list is the new reference; keep when it was first locked.
      if (doc.lock) doc.lock = { ...doc.lock, hash: criteriaHash(doc.criteria), confirmedHash: criteriaHash(doc.criteria) };
      log(`Criteria confirmed at ${now}.`);
    }
  }

  let lockInfo = { lockedNow: false, changedAfterLock: false };
  let state = 'ready';
  if (doc.criteria.length === 0) {
    state = 'needs-draft';
    actions.push(
      `The ticket states no acceptance criteria. Read ${rel(files.ticket)} and write 3–8 testable criteria to ${rel(files.criteria)} ` +
        '("criteria": [{ "id": "AC-1", "title": "<few words>", "text": "<testable statement>", "source": "agent" }]), ' +
        `before you write code. Then run: ${runStage}`,
    );
  } else {
    const codeChanged = changed.some((f) => !LOCKFILES.has(path.basename(f)));
    lockInfo = applyLock(doc, { now, head, codeChanged });
    if (lockInfo.lockedNow) log(`Locked ${doc.criteria.length} criteria at ${head ? head.slice(0, 7) : 'HEAD'}.`);
  }
  writeJson(files.criteria, doc);

  const unconfirmed = unconfirmedDrafts(doc);
  if (state === 'ready' && (lockInfo.lockedNow || flags.refresh)) {
    for (const c of doc.criteria) log(`  ${c.id}${c.source === 'agent' ? ' (agent)' : ''}: ${c.text}`);
  }
  if (unconfirmed.length > 0 && confirmMode !== 'none') {
    actions.push(
      `Show ${unconfirmed.join(', ')} to the user and ask if they match the ticket${confirmMode === 'ask' ? ' (do not wait if they are away)' : ''}. ` +
        `When they agree, run: ${runStage} -- --confirm`,
    );
  }
  if (ticketChanged) actions.push(`The ticket changed since the criteria were taken from it. Review it and run: ${runStage} -- --refresh`);

  // 3. The assessment.
  if (state === 'ready' && !fs.existsSync(files.assessment)) {
    writeJson(files.assessment, skeletonAssessment(doc.criteria));
    log(`Created ${rel(files.assessment)}.`);
  }
  const assessment = readJson(files.assessment);
  const assessedAt = mtime(files.assessment);

  const report = buildReport({
    criteria: doc.criteria,
    assessment,
    changedFiles: changed,
    fileExists: (p) => fs.existsSync(path.join(workDir, p)),
    fileChangedAfter: (p) => assessedAt > 0 && mtime(path.join(workDir, p)) > assessedAt,
    checkTest: makeTestChecker(workDir),
    checkStage: makeStageChecker({ harnessDir, agentId, workDir, env }),
    strict,
    confirm: confirmMode,
    unconfirmed,
    state,
    changedAfterLock: lockInfo.changedAfterLock,
    ticketChanged,
    lock: doc.lock,
    confirmedAt: doc.confirmedAt,
    ticket: doc.ticket,
    extraction: doc.extraction,
    base,
    head,
    now,
  });
  writeReport(files, report);

  if (state === 'ready') {
    const c = report.counts;
    log(`${c.met}/${report.total} met · ${c.partial} partial · ${c.not_met} not met · ${c.not_verifiable} not verifiable · ${c.unassessed} not assessed`);
    for (const row of report.criteria) {
      if (row.result !== 'met' || row.unverified || row.warnings.length > 0) {
        log(`  ${row.id} ${rowLabel(row)}${row.warnings.length ? ` — ${row.warnings.join('; ')}` : ''}`);
      }
    }
    if (report.blocking.length > 0) {
      actions.push(`Before you finish, fill result, title and evidence for ${report.blocking.join(', ')} in ${rel(files.assessment)}, then re-run verify.`);
    }
    if (lockInfo.changedAfterLock) log('⚠ the criteria changed after they were locked — this shows in the report.');
  }
  actions.push(`When you open the PR, paste ${rel(files.reportMd)} into its description.`);
  if (report.status === 'fail') {
    log(strict ? '✗ TICKET_REVIEW_STRICT=1: gaps fail verify.' : '✗ TICKET_REVIEW_CONFIRM=required: the drafted criteria are not confirmed.');
  }

  result.artifacts = [
    { path: rel(outDir), kind: 'directory' },
    { path: rel(files.reportMd), kind: 'report' },
  ];
  return finish(
    {
      state,
      counts: report.counts,
      total: report.total,
      blocking: report.blocking,
      problems: report.problems,
      unconfirmed,
      strict,
      confirm: confirmMode,
      criteria: rel(files.criteria),
      assessment: rel(files.assessment),
      report: rel(files.reportMd),
    },
    report.status,
  );
}

function writeReport(files, report) {
  writeJson(files.reportJson, report);
  fs.writeFileSync(files.reportMd, renderMarkdown(report));
}

if (require.main === module) {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== 'run') {
    process.stderr.write('Usage: node ticket-review.cjs run [--refresh] [--confirm]\n');
    process.exit(2);
  }
  const result = run(rest);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.status === 'pass' ? 0 : 1);
}

module.exports = {
  RESULTS,
  extractCriteria,
  criteriaHash,
  applyLock,
  normalizeCriteria,
  shortTitle,
  skeletonAssessment,
  normalizeEvidence,
  parseTestRef,
  parseTicketFile,
  buildReport,
  renderMarkdown,
  parseGithubIssueUrl,
  fetchGithubTicket,
  makeTestChecker,
  makeStageChecker,
  run,
};
