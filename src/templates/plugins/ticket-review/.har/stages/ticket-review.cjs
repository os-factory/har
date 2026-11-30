#!/usr/bin/env node
/*
 * HAR ticket-review stage logic (installed by `har env add-plugin ticket-review`).
 *
 * The shell wrapper (ticket-review.sh) runs `node ticket-review.cjs run`. This file
 * is plain CommonJS with no dependencies so it runs on any Node ≥ 18 without an
 * install step, and exports its pure helpers for tests.
 *
 * Flow (provider-neutral — HAR never calls a model):
 *   1. criteria.json   — pulled from the bound ticket (HAR_WORK_URL, GitHub via gh)
 *                        or a manual file (TICKET_REVIEW_CRITERIA_FILE). Reused on
 *                        later runs so user-confirmed edits stick (--refresh refetches).
 *   2. assessment.json — written by the coding agent: one result + evidence per
 *                        criterion. A skeleton is created on first run.
 *   3. report.json / report.md — the stage merges both with the session diff,
 *                        flags gaps, and decides the gate (warn by default,
 *                        fail with TICKET_REVIEW_STRICT=1).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const RESULTS = ['met', 'partial', 'not_met', 'not_verifiable'];
const RESULT_LABELS = {
  met: '✅ met',
  partial: '🟡 partially met',
  not_met: '❌ not met',
  not_verifiable: '⚪ not verifiable',
  unassessed: '❔ unassessed',
};
const MAX_DERIVED = 12;
const CHECKABLE = new Set(['file', 'test', 'stage']);

// ── Extraction ────────────────────────────────────────────────────────────────

const HEADING_RE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const LIST_ITEM_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[( |x|X)\]\s+)?(.*)$/;
const TASK_ITEM_RE = /^(\s*)[-*+]\s+\[( |x|X)\]\s+(.*)$/;
const AC_TITLE_RE = /^(?:acceptance\s+criteria|definition\s+of\s+done|\bAC\b)\s*:?\s*$/i;

/** Remove the parts of a ticket body that are not requirements. */
function cleanBody(markdown) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let inFence = false;
  let inCollapsible = false;
  let inComment = false;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (inComment) {
      if (trimmed.includes('-->')) inComment = false;
      out.push({ text: '', line: i + 1 });
      continue;
    }
    if (trimmed.startsWith('<!--')) {
      if (!trimmed.includes('-->')) inComment = true;
      out.push({ text: '', line: i + 1 });
      continue;
    }
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      out.push({ text: '', line: i + 1 });
      continue;
    }
    // Linear-style collapsible section: "+++ Agent notes" … "+++"
    if (/^\+\+\+/.test(trimmed)) {
      inCollapsible = !inCollapsible;
      out.push({ text: '', line: i + 1 });
      continue;
    }
    if (inFence || inCollapsible) {
      out.push({ text: '', line: i + 1 });
      continue;
    }
    // Struck-through lines are scope that was removed from the ticket.
    if (/^(?:[-*+]\s+|\d+[.)]\s+|#+\s+)?~~.*~~\s*$/.test(trimmed)) {
      out.push({ text: '', line: i + 1 });
      continue;
    }
    out.push({ text: raw, line: i + 1 });
  }
  return out;
}

function normalizeText(text) {
  return text
    .replace(/\s+/g, ' ')
    .replace(/^\*\*(.*)\*\*$/, '$1')
    .trim();
}

/** A line that opens a section: a markdown heading, a bold-only line, or a bare "Title:" line. */
function sectionTitle(text) {
  const trimmed = text.trim();
  const heading = HEADING_RE.exec(trimmed);
  if (heading) return { level: heading[1].length, title: heading[2].trim() };
  const bold = /^\*\*(.+?)\*\*:?\s*$/.exec(trimmed);
  if (bold) return { level: 7, title: bold[1].trim() };
  if (AC_TITLE_RE.test(trimmed)) return { level: 7, title: trimmed.replace(/:$/, '') };
  return undefined;
}

/**
 * Collect list items from `lines`, folding nested items and wrapped lines into
 * their top-level parent so each criterion is one entry.
 */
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
    if (current && /^\s+\S/.test(text)) {
      current.text = `${current.text} ${normalizeText(text)}`;
    } else {
      current = undefined;
    }
  }
  return items.filter((item) => item.text.length > 0);
}

/** Lines of the first "Acceptance criteria" section, or undefined. */
function findCriteriaSection(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    const opened = sectionTitle(lines[i].text);
    if (!opened || !/acceptance\s+criteria|definition\s+of\s+done|^AC$/i.test(opened.title)) continue;
    const body = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = sectionTitle(lines[j].text);
      if (next && next.level <= opened.level) break;
      body.push(lines[j]);
    }
    return { title: opened.title, line: lines[i].line, lines: body };
  }
  return undefined;
}

function derivedCandidates(lines) {
  const fromLists = collectListItems(lines, LIST_ITEM_RE).filter((item) => item.text.length >= 12);
  if (fromLists.length > 0) return fromLists;
  // No lists at all: fall back to paragraphs (each non-heading paragraph = one candidate).
  const paragraphs = [];
  let current;
  for (const { text, line } of lines) {
    if (!text.trim() || sectionTitle(text)) {
      current = undefined;
      continue;
    }
    if (current) current.text = `${current.text} ${normalizeText(text)}`;
    else {
      current = { text: normalizeText(text), line };
      paragraphs.push(current);
    }
  }
  return paragraphs.filter((p) => p.text.length >= 20);
}

/**
 * Extract acceptance criteria from a ticket body.
 * Order: explicit "Acceptance criteria" section → task list anywhere → derived.
 * @returns {{ mode: 'explicit-section'|'task-list'|'derived'|'none', criteria: Array }}
 */
function extractCriteria(markdown) {
  const lines = cleanBody(markdown);
  const build = (items, origin) =>
    items.map((item, index) => ({
      id: `AC-${index + 1}`,
      text: item.text,
      derived: origin.kind === 'derived',
      ...(item.checked !== undefined ? { checkedInTicket: item.checked } : {}),
      origin: { ...origin, line: item.line },
    }));

  const section = findCriteriaSection(lines);
  if (section) {
    const items = collectListItems(section.lines, LIST_ITEM_RE);
    if (items.length > 0) {
      return {
        mode: 'explicit-section',
        criteria: build(items, { kind: 'explicit-section', section: section.title }),
      };
    }
  }

  const tasks = collectListItems(lines, TASK_ITEM_RE);
  if (tasks.length > 0) {
    return { mode: 'task-list', criteria: build(tasks, { kind: 'task-list' }) };
  }

  const derived = derivedCandidates(lines).slice(0, MAX_DERIVED);
  if (derived.length > 0) {
    return { mode: 'derived', criteria: build(derived, { kind: 'derived' }) };
  }
  return { mode: 'none', criteria: [] };
}

// ── Assessment ────────────────────────────────────────────────────────────────

function skeletonAssessment(criteria) {
  const out = {
    $comment:
      'Fill one entry per criterion. result: met | partial | not_met | not_verifiable. ' +
      'evidence: files/lines changed ("src/a.ts:10-40"), tests ("test: tests/a.test.ts › handles x"), ' +
      'or verify stages ("stage: unit-tests"). notes: why, required for anything but met.',
    criteria: {},
  };
  for (const c of criteria) {
    out.criteria[c.id] = { result: null, evidence: [], notes: '' };
  }
  return out;
}

const TEST_SEPARATOR_RE = /\s+›\s+|\s+>\s+|::|#/;
const LOOKS_LIKE_PATH_RE = /^[\w./@-]+\.[\w]+$/;

/**
 * Split a test reference into { path?, name? }:
 *   "tests/a.test.ts › suite › case" → path + name, "tests/a.test.ts" → path,
 *   "handles empty input" → name only.
 */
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
    const parsed = parseTestRef(ref);
    return { type, ref, ...parsed, ...(extra.path ? { path: extra.path } : {}), ...(extra.name ? { name: extra.name } : {}) };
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
 * Merge criteria + assessment + diff context into the report model.
 * @param {object} input { criteria, assessment, changedFiles, existingFiles?, strict, ticket, base, head }
 */
function buildReport(input) {
  const changed = new Set(input.changedFiles || []);
  const fileExists = input.fileExists || (() => true);
  const checkTest = input.checkTest;
  const checkStage = input.checkStage;
  const entries = (input.assessment && input.assessment.criteria) || {};
  const rows = input.criteria.map((criterion) => {
    const raw = entries[criterion.id] || {};
    const result = RESULTS.includes(raw.result) ? raw.result : 'unassessed';
    const evidence = (Array.isArray(raw.evidence) ? raw.evidence : []).map(normalizeEvidence);
    const notes = typeof raw.notes === 'string' ? raw.notes.trim() : '';
    const warnings = [];
    if (raw.result != null && !RESULTS.includes(raw.result)) {
      warnings.push(`unknown result "${raw.result}" (use ${RESULTS.join(' | ')})`);
    }
    if ((result === 'met' || result === 'partial') && evidence.length === 0) {
      warnings.push(`${result} without evidence`);
    }
    if (result !== 'met' && result !== 'unassessed' && !notes) {
      warnings.push(`${result} without notes explaining why`);
    }
    for (const ev of evidence) {
      if (ev.type === 'file' && ev.path) {
        if (!fileExists(ev.path)) warnings.push(`evidence file not found: ${ev.path}`);
        else if (changed.size > 0 && !changed.has(ev.path)) {
          warnings.push(`evidence file not changed in this session: ${ev.path}`);
        } else ev.check = 'ok';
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
    }
    return { ...criterion, result, evidence, notes, warnings };
  });

  const counts = { met: 0, partial: 0, not_met: 0, not_verifiable: 0, unassessed: 0 };
  for (const row of rows) counts[row.result] += 1;
  const unknownIds = Object.keys(entries).filter((id) => !input.criteria.some((c) => c.id === id));

  // met, cites checkable evidence (file/test/stage), yet none of it checked out.
  const unconfirmed = (row) =>
    row.evidence.some((ev) => CHECKABLE.has(ev.type)) && !row.evidence.some((ev) => ev.check === 'ok');
  const blocking = rows.filter(
    (row) =>
      row.result === 'not_met' ||
      row.result === 'partial' ||
      row.result === 'unassessed' ||
      (row.result === 'met' && row.evidence.length === 0) ||
      (row.result === 'met' && unconfirmed(row)),
  );
  const status = input.strict && blocking.length > 0 ? 'fail' : 'pass';
  return {
    version: 1,
    generatedAt: input.now || new Date().toISOString(),
    ticket: input.ticket,
    extraction: input.extraction,
    base: input.base,
    head: input.head,
    changedFiles: [...changed],
    strict: Boolean(input.strict),
    status,
    counts,
    total: rows.length,
    blocking: blocking.map((row) => row.id),
    unknownAssessmentIds: unknownIds,
    criteria: rows,
  };
}

// ── Rendering ─────────────────────────────────────────────────────────────────

function cell(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\n+/g, ' ');
}

function renderMarkdown(report) {
  const out = [];
  const t = report.ticket || {};
  const ticketRef = t.url ? `[${t.title || t.url}](${t.url})` : t.title || t.source || 'manual criteria';
  out.push('## Ticket review');
  out.push('');
  out.push(`Ticket: ${ticketRef}`);
  const c = report.counts;
  out.push(
    `Coverage: **${c.met}/${report.total} met**` +
      (c.partial ? ` · ${c.partial} partial` : '') +
      (c.not_met ? ` · ${c.not_met} not met` : '') +
      (c.not_verifiable ? ` · ${c.not_verifiable} not verifiable` : '') +
      (c.unassessed ? ` · ${c.unassessed} unassessed` : ''),
  );
  if (report.extraction && report.extraction.mode === 'derived') {
    out.push('');
    out.push('> The ticket has no explicit acceptance criteria. These were derived from its description — confirm them with the ticket author.');
  }
  out.push('');
  out.push('| ID | Criterion | Result | Evidence |');
  out.push('|----|-----------|--------|----------|');
  for (const row of report.criteria) {
    const label = `${row.text}${row.derived ? ' _(derived)_' : ''}`;
    const evidence = row.evidence.length
      ? row.evidence
          .map((ev) => `${ev.type === 'file' ? `\`${ev.ref}\`` : `${ev.type}: ${ev.ref}`}${ev.check === 'ok' ? ' ✓' : ''}`)
          .join('<br>')
      : '—';
    const result =
      row.result === 'met' && (report.blocking || []).includes(row.id) ? '⚠️ met, unconfirmed' : RESULT_LABELS[row.result];
    out.push(`| ${row.id} | ${cell(label)} | ${result} | ${cell(evidence)} |`);
  }
  const gaps = report.criteria.filter((row) => row.result !== 'met');
  if (gaps.length > 0) {
    out.push('');
    out.push('### Not covered');
    out.push('');
    for (const row of gaps) {
      out.push(`- **${row.id}** (${RESULT_LABELS[row.result]}): ${row.notes || '_no reason given_'}`);
    }
  }
  out.push('');
  out.push('_✓ = checked by the stage: file changed in this session, test found in the repo, or stage passed._');
  const warned = report.criteria.filter((row) => row.warnings.length > 0);
  if (warned.length > 0) {
    out.push('');
    out.push('### Review warnings');
    out.push('');
    for (const row of warned) out.push(`- **${row.id}**: ${row.warnings.join('; ')}`);
  }
  out.push('');
  return out.join('\n');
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
  const raw = exec('gh', [sub, 'view', String(ref.number), '--repo', `${ref.owner}/${ref.repo}`, '--json', 'title,body,url'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = JSON.parse(raw);
  return { source: 'github', url: parsed.url || url, title: parsed.title, body: parsed.body || '' };
}

// ── CLI ───────────────────────────────────────────────────────────────────────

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

function changedFiles(workDir, base) {
  const files = new Set();
  const add = (out) => out.split('\n').map((s) => s.trim()).filter(Boolean).forEach((f) => files.add(f));
  if (base) add(git(workDir, ['diff', '--name-only', `${base}...HEAD`]));
  add(git(workDir, ['diff', '--name-only', 'HEAD']));
  add(git(workDir, ['ls-files', '--others', '--exclude-standard']));
  return [...files].filter((f) => !f.startsWith('.har/artifacts/'));
}

/** Check a test reference against the work dir: file exists, name appears in it. */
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

function listRunRecords(harnessDir, agentId) {
  const runsDir = path.join(harnessDir, 'runs');
  let days = [];
  try {
    days = fs.readdirSync(runsDir).sort().reverse();
  } catch {
    return [];
  }
  const files = [];
  for (const day of days.slice(0, 7)) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(runsDir, day));
    } catch {
      continue;
    }
    for (const name of names.sort().reverse()) {
      if (name.endsWith(`_agent-${agentId}.json`)) files.push(path.join(runsDir, day, name));
    }
  }
  return files;
}

/**
 * Check a stage reference: it must be registered, and have passed — earlier in
 * the current verify (HAR_VERIFY_RESULTS) or in its latest run in this session.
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
    records = records || listRunRecords(harnessDir, agentId);
    for (const file of records) {
      const rec = readJson(file);
      if (!rec || (rec.workDir && path.resolve(rec.workDir) !== path.resolve(workDir))) continue;
      if (since && rec.startedAt && rec.startedAt < since) continue;
      if (rec.stageId === id) return { pass: rec.status === 'pass', file };
      const step = rec.stageId === 'verify' && rec.result && Array.isArray(rec.result.stages)
        ? rec.result.stages.find((st) => st.name === id)
        : undefined;
      if (step) return { pass: Boolean(step.pass), file };
    }
    return undefined;
  };
  return (id) => {
    if (id === 'ticket-review') return { ok: false, reason: 'ticket-review cannot be evidence for itself' };
    if (!stageIds.has(id)) return { ok: false, reason: `unknown stage: ${id} (not in .har/stages.json)` };
    const now = current.find((st) => st.name === id);
    if (now) {
      return now.pass ? { ok: true, source: 'this verify' } : { ok: false, reason: `stage ${id} failed in this verify` };
    }
    const prev = lastRun(id);
    if (!prev) return { ok: false, reason: `stage ${id} has not run in this session` };
    const source = path.relative(harnessDir, prev.file);
    return prev.pass ? { ok: true, source } : { ok: false, reason: `stage ${id} failed in its last run (${source})` };
  };
}

function log(message) {
  process.stderr.write(`==> [ticket-review] ${message}\n`);
}

/** Load (or pull) criteria.json. Returns undefined when there is nothing to review. */
function loadCriteria({ outDir, env, refresh, workDir }) {
  const criteriaFile = path.join(outDir, 'criteria.json');
  const manualFile = env.TICKET_REVIEW_CRITERIA_FILE
    ? path.resolve(workDir, env.TICKET_REVIEW_CRITERIA_FILE)
    : undefined;
  const wantedUrl = manualFile ? `file:${manualFile}` : env.HAR_WORK_URL || '';
  const existing = readJson(criteriaFile);
  if (!refresh && existing && existing.ticket && existing.ticket.url === wantedUrl && Array.isArray(existing.criteria)) {
    return { doc: existing, fresh: false };
  }

  let ticket;
  if (manualFile) {
    if (!fs.existsSync(manualFile)) throw new Error(`TICKET_REVIEW_CRITERIA_FILE not found: ${manualFile}`);
    const content = fs.readFileSync(manualFile, 'utf8');
    if (manualFile.endsWith('.json')) {
      const parsed = JSON.parse(content);
      const list = Array.isArray(parsed) ? parsed : parsed.criteria || [];
      const doc = {
        version: 1,
        ticket: { source: 'manual', url: wantedUrl, title: path.basename(manualFile) },
        extraction: { mode: 'manual' },
        criteria: list.map((item, i) => ({
          id: (item && item.id) || `AC-${i + 1}`,
          text: typeof item === 'string' ? item : item.text,
          derived: false,
          origin: { kind: 'manual' },
        })),
      };
      writeJson(criteriaFile, doc);
      return { doc, fresh: true };
    }
    ticket = { source: 'manual', url: wantedUrl, title: path.basename(manualFile), body: content };
  } else if (env.HAR_WORK_URL) {
    if (!parseGithubIssueUrl(env.HAR_WORK_URL)) {
      log(`bound ticket ${env.HAR_WORK_URL} is not a GitHub issue — only GitHub is supported in this version.`);
      log('Export the criteria to a file and set TICKET_REVIEW_CRITERIA_FILE in .har/harness.env.');
      return undefined;
    }
    ticket = fetchGithubTicket(env.HAR_WORK_URL);
    ticket.url = env.HAR_WORK_URL;
  } else {
    return undefined;
  }

  const extraction = extractCriteria(ticket.body);
  const doc = {
    version: 1,
    ticket: { source: ticket.source, url: ticket.url, title: ticket.title },
    extraction: { mode: extraction.mode },
    criteria: extraction.criteria,
  };
  writeJson(criteriaFile, doc);
  return { doc, fresh: true };
}

function run(argv, env = process.env) {
  const refresh = argv.includes('--refresh');
  const agentId = env.AGENT_ID;
  const workDir = env.WORK_DIR || process.cwd();
  const harnessDir = env.HAR_HARNESS_DIR || path.join(process.cwd(), '.har');
  const outDir = path.join(workDir, '.har', 'artifacts', 'ticket-review');
  const mirrorDir = path.join(harnessDir, 'artifacts', 'ticket-review');
  const strict = /^(1|true|yes|on)$/i.test(env.TICKET_REVIEW_STRICT || '');
  const result = { status: 'pass', stageId: 'ticket-review', kind: 'custom', data: {} };

  let loaded;
  try {
    loaded = loadCriteria({ outDir, env, refresh, workDir });
  } catch (error) {
    log(`✗ could not read the ticket: ${error.message}`);
    result.status = strict ? 'fail' : 'pass';
    result.error = `ticket fetch failed: ${error.message}`;
    result.data.skipped = true;
    return result;
  }
  if (!loaded) {
    log('No ticket bound to this slot (HAR_WORK_URL unset) and no TICKET_REVIEW_CRITERIA_FILE — skipping.');
    log('Bind one with: har env work-bind --work-id <id> --work-url <issue url>');
    result.data.skipped = true;
    result.data.reason = 'no-ticket';
    return result;
  }

  const { doc, fresh } = loaded;
  const criteriaRel = path.relative(workDir, path.join(outDir, 'criteria.json'));
  const assessmentFile = path.join(outDir, 'assessment.json');
  const assessmentRel = path.relative(workDir, assessmentFile);

  if (doc.criteria.length === 0) {
    log(`No acceptance criteria found in ${doc.ticket.url || 'the ticket'}.`);
    log(`Add them by hand to ${criteriaRel} (array of { id, text }) and re-run.`);
    result.data = { skipped: true, reason: 'no-criteria', criteria: criteriaRel };
    return result;
  }

  if (fresh) {
    log(`Pulled ${doc.criteria.length} criteria (${doc.extraction.mode}) from ${doc.ticket.url} → ${criteriaRel}`);
    for (const c of doc.criteria) log(`  ${c.id}${c.derived ? ' (derived)' : ''}: ${c.text}`);
    log('ASK THE USER to confirm these criteria before you write code; edit criteria.json if they are wrong.');
  }

  if (!fs.existsSync(assessmentFile)) {
    writeJson(assessmentFile, skeletonAssessment(doc.criteria));
    log(`Created ${assessmentRel} — fill result + evidence per criterion before you finish.`);
  }
  const assessment = readJson(assessmentFile);
  if (!assessment) {
    log(`✗ ${assessmentRel} is not valid JSON`);
  }

  const base = resolveBase(workDir, harnessDir, agentId);
  const report = buildReport({
    criteria: doc.criteria,
    assessment,
    changedFiles: changedFiles(workDir, base),
    fileExists: (rel) => fs.existsSync(path.join(workDir, rel)),
    checkTest: makeTestChecker(workDir),
    checkStage: makeStageChecker({ harnessDir, agentId, workDir, env }),
    strict,
    ticket: doc.ticket,
    extraction: doc.extraction,
    base,
    head: git(workDir, ['rev-parse', 'HEAD']),
  });
  const markdown = renderMarkdown(report);
  for (const dir of [outDir, mirrorDir]) {
    writeJson(path.join(dir, 'report.json'), report);
    fs.writeFileSync(path.join(dir, 'report.md'), markdown);
    if (dir !== outDir) writeJson(path.join(dir, 'criteria.json'), doc);
  }

  const c = report.counts;
  log(`${c.met}/${report.total} met · ${c.partial} partial · ${c.not_met} not met · ${c.not_verifiable} not verifiable · ${c.unassessed} unassessed`);
  for (const row of report.criteria) {
    if (row.result !== 'met' || row.warnings.length > 0) {
      log(`  ${row.id} ${RESULT_LABELS[row.result]}${row.warnings.length ? ` — ${row.warnings.join('; ')}` : ''}`);
    }
  }
  if (report.blocking.length > 0) {
    log(
      strict
        ? `✗ strict mode: ${report.blocking.join(', ')} block verify (TICKET_REVIEW_STRICT=1)`
        : `⚠ ${report.blocking.join(', ')} need attention — update ${assessmentRel} (warning only; TICKET_REVIEW_STRICT=1 fails verify)`,
    );
  } else {
    log('✓ every criterion is assessed with evidence');
  }

  result.status = report.status;
  result.data = {
    counts: report.counts,
    total: report.total,
    blocking: report.blocking,
    strict,
    criteria: criteriaRel,
    assessment: assessmentRel,
    report: path.relative(workDir, path.join(outDir, 'report.md')),
  };
  result.artifacts = [
    { path: '.har/artifacts/ticket-review', kind: 'directory' },
    { path: '.har/artifacts/ticket-review/report.json', kind: 'report' },
  ];
  return result;
}

if (require.main === module) {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== 'run') {
    process.stderr.write('Usage: node ticket-review.cjs run [--refresh]\n');
    process.exit(2);
  }
  const result = run(rest);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.status === 'pass' ? 0 : 1);
}

module.exports = {
  RESULTS,
  extractCriteria,
  skeletonAssessment,
  normalizeEvidence,
  parseTestRef,
  makeTestChecker,
  makeStageChecker,
  buildReport,
  renderMarkdown,
  parseGithubIssueUrl,
  fetchGithubTicket,
  run,
};
