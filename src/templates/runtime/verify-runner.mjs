#!/usr/bin/env node
// Verification runner: executes the stages.json verification plan.
// Invoked by `har env verify` after it sources harness.env and the agent env
// file (so the full slot environment is inherited). Replaces the bash
// run_step/run_http_step/RESULTS_JSON plumbing: step names may contain any
// characters, no result is ever silently dropped, and stage env vars are
// passed as real environment entries instead of eval'd shell prefixes.
//
// Usage: verify-runner.mjs --agent <id> [--full]
// Env:   HAR_HARNESS_DIR (the main checkout's .har dir), WORK_DIR (step cwd),
//        HAR_DEFINITION_DIR (optional, #611: the .har dir whose stages.json and
//        stage scripts run — the slot work dir's own when it has one; defaults
//        to HAR_HARNESS_DIR). Personal scripts (`local/…`) are gitignored, so
//        they always resolve under HAR_HARNESS_DIR.
// Each step also receives HAR_VERIFY_RESULTS: a JSON array of the steps that
// already ran in this verify ([{name, pass, ms}]), so a summarizing stage can
// cite them as evidence.
//
// Contract (stdout): { status, agent_id, total_ms, stages: [{name, pass, ms, output?}] }
// Quick mode stops at the first failing step; full mode runs the whole plan.
//
// Stage logs (ADR 0005 section 4): each stage's stdout and stderr are kept
// interleaved in arrival order, and only the LAST 1 MiB is held in memory (a
// ring buffer). With HAR_STAGE_LOG_DIR set, the runner writes
// <dir>/<stage-id>.log and <dir>/index.json, which lists per stage the log and
// the files the stage created or changed under <WORK_DIR>/.har/<artifactsDir>/.
// `har env verify` then moves <dir> to .har/<artifactsDir>/<factory-run-id>/.
//
// Log file format: the output as is when it is at most 1 MiB. Longer output
// starts with ONE header line, `[har] <N> bytes dropped, last <K> bytes kept\n`,
// followed by the last K bytes; the header counts toward the cap, so the whole
// file is at most 1048576 bytes. The cut never starts inside a UTF-8 sequence
// (up to 3 continuation bytes after the cut are dropped too, and counted in N).
//
// Time limit (#556): each stage runs at most its `timeoutMs`, else
// HARNESS_STAGE_TIMEOUT_MS from the environment, else 30 minutes. A stage runs
// as the leader of its own process group; past the limit the whole group gets
// SIGTERM, then SIGKILL after a grace period, and the step fails with
// `reason: "timeout"`. Signals sent to the runner are forwarded to the group.

import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve, join, relative, sep } from 'node:path';

const RUNNABLE_KINDS = new Set(['test', 'custom']);

const args = process.argv.slice(2);
const full = args.includes('--full');
const agentIdx = args.indexOf('--agent');
const agentId = agentIdx >= 0 ? Number(args[agentIdx + 1]) : NaN;
if (!Number.isInteger(agentId)) {
  process.stderr.write('verify-runner: --agent <id> is required\n');
  process.exit(2);
}

const harnessDir = process.env.HAR_HARNESS_DIR;
const workDir = process.env.WORK_DIR;
if (!harnessDir || !workDir) {
  process.stderr.write('verify-runner: HAR_HARNESS_DIR and WORK_DIR must be set\n');
  process.exit(2);
}

const definitionDir = process.env.HAR_DEFINITION_DIR || harnessDir;

let registry;
try {
  registry = JSON.parse(readFileSync(join(definitionDir, 'stages.json'), 'utf8'));
} catch (err) {
  process.stderr.write(`verify-runner: cannot read ${join(definitionDir, 'stages.json')}: ${err.message}\n`);
  process.exit(2);
}

// HAR_VERIFY_STAGES: the stage ids of the `verify` pipeline's station, in a repo
// that has the line instead of verificationStages. The station already decides
// what runs, so the tier filter does not apply to them.
let lineIds;
if (process.env.HAR_VERIFY_STAGES) {
  try {
    const parsed = JSON.parse(process.env.HAR_VERIFY_STAGES);
    if (Array.isArray(parsed)) lineIds = parsed.filter((id) => typeof id === 'string');
  } catch {
    process.stderr.write('verify-runner: HAR_VERIFY_STAGES is not a JSON array of stage ids; ignoring it\n');
  }
}
const fromLine = lineIds !== undefined;
const listName = fromLine ? `the ${process.env.HAR_VERIFY_LINE || 'verify'} pipeline` : 'verificationStages';
const ids = fromLine ? lineIds : Array.isArray(registry.verificationStages) ? registry.verificationStages : [];
const stages = Array.isArray(registry.stages) ? registry.stages : [];

const plan = [];
const phantoms = [];
for (const id of ids) {
  const stage = stages.find((s) => s && s.id === id);
  if (!stage || !RUNNABLE_KINDS.has(stage.kind)) {
    phantoms.push(id);
    continue;
  }
  if (!fromLine && !full && stage.tier !== 'quick') continue;
  plan.push(stage);
}

for (const id of phantoms) {
  process.stderr.write(
    `  ! ${listName} lists "${id}", which has no registered runnable stage — fix .har/stages.json (har env doctor reports this)\n`,
  );
}

function stepCommand(stage) {
  if (stage.script) {
    const personal = stage.script.replace(/\\/g, '/').replace(/^\.\//, '').startsWith('local/');
    const script = resolve(personal ? harnessDir : definitionDir, stage.script);
    const quoted = `'${script.replace(/'/g, "'\\''")}'`;
    return stage.requiresAgentId === false ? quoted : `${quoted} ${agentId}`;
  }
  if (stage.command) {
    return stage.command.split('{agentId}').join(String(agentId));
  }
  return null;
}

// Failing output is cut to its LAST lines: compilers and test runners print the
// failing tests and the run summary at the end, after the build noise (#368).
const STDERR_TAIL_LINES = 30;
const RECORD_TAIL_LINES = 50;

function tailLines(text, max) {
  const lines = text.split('\n');
  if (lines.length <= max) return lines;
  return [`… (${lines.length - max} earlier lines omitted)`, ...lines.slice(-max)];
}

/** Bytes of a stage log kept on disk, header included (ADR 0005 section 4). */
const STAGE_LOG_LIMIT = 1024 * 1024;

/** Fixed-size byte ring: remembers the last `capacity` bytes written and the total. */
class TailBuffer {
  constructor(capacity) {
    this.buf = Buffer.alloc(capacity);
    this.capacity = capacity;
    this.start = 0;
    this.length = 0;
    this.total = 0;
  }

  write(chunk) {
    this.total += chunk.length;
    if (chunk.length >= this.capacity) {
      chunk.copy(this.buf, 0, chunk.length - this.capacity);
      this.start = 0;
      this.length = this.capacity;
      return;
    }
    let end = (this.start + this.length) % this.capacity;
    let offset = 0;
    while (offset < chunk.length) {
      const n = Math.min(chunk.length - offset, this.capacity - end);
      chunk.copy(this.buf, end, offset, offset + n);
      offset += n;
      end = (end + n) % this.capacity;
    }
    const overflow = Math.max(0, this.length + chunk.length - this.capacity);
    this.length = Math.min(this.capacity, this.length + chunk.length);
    this.start = (this.start + overflow) % this.capacity;
  }

  /** The kept bytes, oldest first. */
  bytes() {
    if (this.start + this.length <= this.capacity) {
      return Buffer.from(this.buf.subarray(this.start, this.start + this.length));
    }
    return Buffer.concat([this.buf.subarray(this.start), this.buf.subarray(0, (this.start + this.length) % this.capacity)]);
  }
}

/** The stage log as written: whole output, or a header line + the tail, at most `limit` bytes. */
function formatStageLog(tail, total, limit) {
  if (total <= limit) return tail;
  let budget = limit;
  for (;;) {
    let cut = Math.max(0, tail.length - budget);
    const stop = Math.min(tail.length, cut + 3);
    while (cut < stop && (tail[cut] & 0xc0) === 0x80) cut += 1;
    const kept = tail.length - cut;
    const header = Buffer.from(`[har] ${total - kept} bytes dropped, last ${kept} bytes kept\n`);
    if (header.length + kept <= limit) return Buffer.concat([header, tail.subarray(cut)]);
    budget = Math.min(budget - 1, limit - header.length);
  }
}

/** Same value as DEFAULT_STAGE_TIMEOUT_MS in @har/schemas (a test keeps them equal). */
const DEFAULT_STAGE_TIMEOUT_MS = 30 * 60 * 1000;
/** SIGTERM first, SIGKILL this long after. */
const KILL_GRACE_MS = 5000;
const TIMEOUT_EXIT_CODE = 124;
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function stageTimeoutMs(stage) {
  if (Number.isInteger(stage.timeoutMs) && stage.timeoutMs > 0) return stage.timeoutMs;
  const raw = process.env.HARNESS_STAGE_TIMEOUT_MS;
  if (raw && /^\d+$/.test(raw) && Number(raw) > 0) return Number(raw);
  return DEFAULT_STAGE_TIMEOUT_MS;
}

function formatTimeout(ms) {
  if (ms < 1000) return `${ms}ms`;
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes === 0) return `${seconds}s`;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
  } catch {
    // the group is gone
  }
}

function runStep(cmd, options, timeoutMs) {
  return new Promise((done) => {
    const tail = new TailBuffer(STAGE_LOG_LIMIT);
    let child;
    try {
      child = spawn('bash', ['-c', cmd], { ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      tail.write(Buffer.from(`${err.message}\n`));
      done({ status: 1, tail, timedOut: false });
      return;
    }
    let timedOut = false;
    let settled = false;
    const timers = [];
    const forwarders = [];
    const settle = (status) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      for (const [signal, handler] of forwarders) process.off(signal, handler);
      done({ status, tail, timedOut });
    };
    child.stdout.on('data', (chunk) => tail.write(chunk));
    child.stderr.on('data', (chunk) => tail.write(chunk));
    child.on('error', (err) => tail.write(Buffer.from(`${err.message}\n`)));
    child.on('close', (code, signal) => {
      if (timedOut) return settle(TIMEOUT_EXIT_CODE);
      if (code !== null) return settle(code);
      // Killed by a signal: fail with 128 + its number, as a shell reports it, and say so.
      if (signal) {
        const status = 128 + (osConstants.signals[signal] ?? 0);
        tail.write(Buffer.from(`\n[har] killed by ${signal} (exit ${status})\n`));
        return settle(status);
      }
      settle(1);
    });
    const pgid = child.pid;
    if (pgid === undefined) return;
    for (const signal of FORWARDED_SIGNALS) {
      const handler = () => {
        signalGroup(pgid, signal);
        for (const [s, h] of forwarders) process.off(s, h);
        process.kill(process.pid, signal);
      };
      forwarders.push([signal, handler]);
      process.on(signal, handler);
    }
    timers.push(
      setTimeout(() => {
        timedOut = true;
        tail.write(Buffer.from(`\n[har] timed out after ${formatTimeout(timeoutMs)} — killing the process tree\n`));
        signalGroup(pgid, 'SIGTERM');
        timers.push(
          setTimeout(() => {
            signalGroup(pgid, 'SIGKILL');
            // A descendant that left the group can hold the pipes open: stop waiting.
            timers.push(
              setTimeout(() => {
                child.stdout.destroy();
                child.stderr.destroy();
                settle(TIMEOUT_EXIT_CODE);
              }, 1000),
            );
          }, KILL_GRACE_MS),
        );
      }, timeoutMs),
    );
  });
}

const stageLogDir = process.env.HAR_STAGE_LOG_DIR ? resolve(process.env.HAR_STAGE_LOG_DIR) : undefined;
// Stages never see these: a stage that runs another verify (or the runner
// itself, as the test suites do) must not write into this one's logs, read
// this one's stages.json, or run this one's verify-line stages.
const stageBaseEnv = { ...process.env };
delete stageBaseEnv.HAR_STAGE_LOG_DIR;
delete stageBaseEnv.HAR_DEFINITION_DIR;
delete stageBaseEnv.HAR_VERIFY_STAGES;
delete stageBaseEnv.HAR_VERIFY_LINE;
const artifactsRoot = join(workDir, '.har', typeof registry.artifactsDir === 'string' && registry.artifactsDir ? registry.artifactsDir : 'artifacts');
const UUID_DIR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ATTRIBUTED_FILES = 1000;

/**
 * Regular files under the artifacts dir → "size:mtime:ino". Other factory runs'
 * log directories (UUID-named, top level) and the log staging dir are skipped.
 */
function snapshotArtifacts() {
  const files = new Map();
  if (!stageLogDir) return files;
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (depth === 0 && (UUID_DIR.test(entry.name) || entry.name === '.staging')) continue;
      if (full === stageLogDir) continue;
      if (entry.isDirectory()) {
        if (depth < 16) walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const st = lstatSync(full);
        files.set(relative(artifactsRoot, full).split(sep).join('/'), `${st.size}:${st.mtimeMs}:${st.ino}`);
      } catch {
        // vanished between readdir and stat
      }
    }
  };
  walk(artifactsRoot, 0);
  return files;
}

function changedArtifacts(before, after) {
  const changed = [];
  for (const [name, sig] of after) {
    if (before.get(name) !== sig) changed.push(name);
  }
  return changed.sort().slice(0, MAX_ATTRIBUTED_FILES);
}

function stageLogFileName(id) {
  return `${id.replace(/[^A-Za-z0-9._-]/g, '_')}.log`;
}

const index = { version: 1, limitBytes: STAGE_LOG_LIMIT, stages: [] };
if (stageLogDir) {
  try {
    mkdirSync(stageLogDir, { recursive: true });
  } catch (err) {
    process.stderr.write(`verify-runner: cannot create ${stageLogDir}: ${err.message}\n`);
  }
}

// What is running now, for `har env status`. Best effort; a reader ignores it once this pid is gone.
const progressFile = join(harnessDir, 'logs', `verify-agent-${agentId}.json`);
function writeProgress(stage, done) {
  try {
    mkdirSync(dirname(progressFile), { recursive: true });
    writeFileSync(progressFile, JSON.stringify({ pid: process.pid, stage, done, total: plan.length }));
  } catch {
    // progress is informational
  }
}

const results = [];
let overallPass = true;
const startTotal = Date.now();

for (const stage of plan) {
  const cmd = stepCommand(stage);
  if (cmd === null) {
    results.push({ name: stage.id, pass: false, ms: 0, output: 'stage has neither script nor command' });
    overallPass = false;
    if (!full) break;
    continue;
  }

  process.stderr.write(`  → ${`${stage.id}...`.padEnd(40)}`);
  writeProgress(stage.id, results.length);
  const before = snapshotArtifacts();
  const start = Date.now();
  const timeoutMs = stageTimeoutMs(stage);
  const child = await runStep(
    cmd,
    {
      cwd: stage.cwd ? resolve(workDir, stage.cwd) : workDir,
      env: {
        ...stageBaseEnv,
        ...(stage.env ?? {}),
        HAR_AGENT_ID: String(agentId),
        HAR_VERIFY_RESULTS: JSON.stringify(results.map(({ name, pass, ms }) => ({ name, pass, ms }))),
      },
    },
    timeoutMs,
  );
  const ms = Date.now() - start;
  const kept = child.tail.bytes();
  const output = kept.toString('utf8').trim();
  const pass = child.status === 0 && !child.timedOut;

  if (stageLogDir) {
    const log = stageLogFileName(stage.id);
    const entry = { id: stage.id, log: null, totalBytes: child.tail.total, artifacts: changedArtifacts(before, snapshotArtifacts()) };
    try {
      writeFileSync(join(stageLogDir, log), formatStageLog(kept, child.tail.total, STAGE_LOG_LIMIT));
      entry.log = log;
    } catch (err) {
      process.stderr.write(`verify-runner: cannot write the ${stage.id} log: ${err.message}\n`);
    }
    index.stages.push(entry);
  }

  if (pass) {
    process.stderr.write(`✓ (${ms}ms)\n`);
    results.push({ name: stage.id, pass: true, ms });
  } else {
    process.stderr.write(child.timedOut ? `✗ timed out after ${formatTimeout(timeoutMs)} (${ms}ms)\n` : `✗ (${ms}ms)\n`);
    for (const line of tailLines(output, STDERR_TAIL_LINES)) {
      process.stderr.write(`    ${line}\n`);
    }
    results.push({
      name: stage.id,
      pass: false,
      ms,
      output: tailLines(output, RECORD_TAIL_LINES).join('\n'),
      ...(child.timedOut ? { reason: 'timeout' } : {}),
    });
    overallPass = false;
    if (!full) break;
  }
}

if (stageLogDir) {
  try {
    writeFileSync(join(stageLogDir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`verify-runner: cannot write the stage log index: ${err.message}\n`);
  }
}

const out = {
  status: overallPass && results.length > 0 ? 'pass' : 'fail',
  agent_id: agentId,
  total_ms: Date.now() - startTotal,
  stages: results,
};
process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
process.exit(out.status === 'pass' ? 0 : 1);
