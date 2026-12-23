#!/usr/bin/env bash
# Cloudsmith package policy check of an agent slot.
# Reads the work dir's npm lockfile and requests every package through the
# team's Cloudsmith repository, the way CI's `npm ci` does. Fails naming each
# package Cloudsmith blocks (deny policy), quarantines (vulnerability policy) or
# does not have. Vulnerability quarantine happens after a package is first
# cached, so the stage waits for Cloudsmith's scan of new packages, up to
# HARNESS_CLOUDSMITH_SCAN_WAIT seconds.
# Outputs JSON to stdout, human-readable progress to stderr.
#
# Usage: ./.har/stages/package-policy.sh <agent-id>
#
# Needs a Cloudsmith API key with read access to the repository:
# CLOUDSMITH_API_KEY in the shell that runs har (never in .har/harness.env), or
# the Cloudsmith CLI's credentials.ini. The key is only sent to Cloudsmith.
# See: ./.har/stages/CLOUDSMITH.md for the adaptation guide.
set -euo pipefail

# The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR, with
# harness.env and the slot env file already sourced.
HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
REPO_ROOT="$(cd "$HARNESS_DIR/.." && pwd)"
AGENT_ID="${1:-${AGENT_ID:?Usage: package-policy.sh <agent-id>}}"
ENV_FILE="${ENV_FILE:?No slot env for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"
WORK_DIR="${WORK_DIR:?No slot work dir for agent ${AGENT_ID}. Run har env launch ${AGENT_ID} first}"

ARTIFACT_DIR="${WORK_DIR:-$REPO_ROOT}/.har/artifacts/package-policy"
mkdir -p "$ARTIFACT_DIR"
rm -f "$ARTIFACT_DIR/report.json"

now_ms() { node -e 'process.stdout.write(String(Date.now()))'; }
STARTED_MS="$(now_ms)"
export AGENT_ID WORK_DIR ARTIFACT_DIR STARTED_MS
exec node - <<'JS'
const fs = require('fs');
const os = require('os');
const path = require('path');

const env = process.env;
const started = Number(env.STARTED_MS) || Date.now();
const log = (msg) => process.stderr.write(`==> [package-policy agent-${env.AGENT_ID}] ${msg}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let KEY = '';
const plural = (n) => `${n} package${n === 1 ? '' : 's'}`;
const redact = (text) => (KEY ? String(text).split(KEY).join('<redacted>') : String(text));

const out = {
  status: 'fail', outcome: 'error', stageId: 'package-policy', kind: 'test',
  agent_id: Number(env.AGENT_ID), total_ms: 0,
  repository: undefined, registry: undefined, lockfile: undefined, scan_wait_s: undefined,
  checked: 0, counts: undefined, violations: [], pending: [], skipped: 0, note: undefined, error: undefined,
  artifacts: [
    { path: '.har/artifacts/package-policy', kind: 'directory' },
    { path: '.har/artifacts/package-policy/report.json', kind: 'report' },
  ],
};
function finish(error, packages) {
  if (error) { out.error = error; out.status = 'fail'; out.outcome = 'error'; }
  out.total_ms = Date.now() - started;
  const text = redact(JSON.stringify(out, null, 2));
  try { fs.writeFileSync(path.join(env.ARTIFACT_DIR, 'report.json'), redact(JSON.stringify({ ...out, packages }, null, 2)) + '\n'); } catch {}
  process.stdout.write(text + '\n');
  process.exit(out.status === 'pass' ? 0 : 1);
}

(async () => {
  // ── Lockfile ────────────────────────────────────────────────────────────────
  const projectDir = path.resolve(env.WORK_DIR, env.HARNESS_CLOUDSMITH_PROJECT_DIR || '.');
  const lockfile = ['npm-shrinkwrap.json', 'package-lock.json'].map((f) => path.join(projectDir, f)).find((f) => fs.existsSync(f));
  if (!lockfile) {
    const where = path.relative(env.WORK_DIR, projectDir) || 'the work dir';
    const other = ['pnpm-lock.yaml', 'yarn.lock'].filter((f) => fs.existsSync(path.join(projectDir, f)));
    return finish(other.length
      ? `No package-lock.json in ${where}. ${other.join(' and ')} ${other.length > 1 ? 'are' : 'is'} not covered yet: this stage reads npm lockfiles (package-lock.json, npm-shrinkwrap.json)`
      : `No package-lock.json in ${where}. Run npm install to create it, or set HARNESS_CLOUDSMITH_PROJECT_DIR to the folder CI installs in`);
  }
  out.lockfile = path.relative(env.WORK_DIR, lockfile);
  let lock;
  try { lock = JSON.parse(fs.readFileSync(lockfile, 'utf8')); } catch (e) { return finish(`${out.lockfile} is not valid JSON: ${e.message}`); }
  if (!lock.packages) return finish(`${out.lockfile} is lockfileVersion ${lock.lockfileVersion || 1}. This stage reads lockfileVersion 2 or 3 (npm 7 or later): run npm install with a current npm`);
  const wanted = new Map();
  for (const [key, p] of Object.entries(lock.packages)) {
    if (!key || p.link || p.inBundle || !p.version) continue;
    // Git, file and other non-registry dependencies never go through the registry.
    if (p.resolved && !/^https?:\/\/[^#]+\.tgz$/.test(p.resolved)) { out.skipped++; continue; }
    const name = p.name || key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    wanted.set(`${name}@${p.version}`, { name, version: p.version });
  }

  // ── Repository, registry and key ────────────────────────────────────────────
  const npmrcRegistry = [projectDir, env.WORK_DIR].map((d) => {
    try { return (fs.readFileSync(path.join(d, '.npmrc'), 'utf8').match(/^\s*registry\s*=\s*(\S+)/m) || [])[1]; } catch { return undefined; }
  }).find(Boolean);
  const fromUrl = (u) => (u && (u.match(/npm\.cloudsmith\.io\/([^/\s]+)\/([^/\s]+)/) || []).slice(1, 3).join('/')) || '';
  const repo = env.HARNESS_CLOUDSMITH_REPO || fromUrl(env.HARNESS_CLOUDSMITH_REGISTRY_URL) || fromUrl(npmrcRegistry);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return finish(repo ? `HARNESS_CLOUDSMITH_REPO must be <workspace>/<repository> (got '${repo}')`
      : 'No Cloudsmith repository: the work dir .npmrc has no registry=https://npm.cloudsmith.io/<workspace>/<repository>/ line. Set HARNESS_CLOUDSMITH_REPO in .har/harness.env to the repository CI installs from');
  }
  const cloudsmithNpmrc = npmrcRegistry && /cloudsmith/.test(npmrcRegistry) && !npmrcRegistry.includes('${') ? npmrcRegistry : '';
  let registry = env.HARNESS_CLOUDSMITH_REGISTRY_URL || cloudsmithNpmrc || `https://npm.cloudsmith.io/${repo}/`;
  if (!registry.endsWith('/')) registry += '/';
  const api = (env.HARNESS_CLOUDSMITH_API_URL || 'https://api.cloudsmith.io').replace(/\/+$/, '');
  const waitRaw = env.HARNESS_CLOUDSMITH_SCAN_WAIT || '180';
  if (!/^\d+$/.test(waitRaw)) return finish(`HARNESS_CLOUDSMITH_SCAN_WAIT must be a number of seconds (got '${waitRaw}')`);
  const wait = Number(waitRaw);
  Object.assign(out, { repository: repo, registry, scan_wait_s: wait });

  KEY = (env.CLOUDSMITH_API_KEY || '').trim();
  if (!KEY) {
    // The Cloudsmith CLI's own credentials file, in the places the CLI looks.
    const home = os.homedir();
    const dirs = [path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'cloudsmith'),
      path.join(home, 'Library', 'Application Support', 'cloudsmith'), path.join(home, '.cloudsmith')];
    for (const d of dirs) {
      let text;
      try { text = fs.readFileSync(path.join(d, 'credentials.ini'), 'utf8'); } catch { continue; }
      const section = (text.split(/^\s*\[/m).find((s) => /^default\]/.test(s)) || '');
      const m = section.match(/^\s*api_key\s*=\s*(\S+)/m);
      if (m) { KEY = m[1]; break; }
    }
  }
  if (!KEY) return finish('No Cloudsmith API key. Export CLOUDSMITH_API_KEY in the shell that runs har (never in .har/harness.env), or run cloudsmith login once so ~/.cloudsmith/credentials.ini has it');

  const list = [...wanted.values()];
  out.checked = list.length;
  log(`${plural(list.length)} from ${out.lockfile} through ${redact(registry)} (${repo})`);

  // ── Requests ────────────────────────────────────────────────────────────────
  class Stop extends Error {}
  async function get(url, headers) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(60_000) });
      } catch (e) {
        throw new Stop(`Could not reach ${new URL(url).host} (${e.cause?.code || e.name}: ${e.cause?.message || e.message}). Check the network and HARNESS_CLOUDSMITH_REGISTRY_URL / HARNESS_CLOUDSMITH_API_URL`);
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 2) { await res.arrayBuffer().catch(() => {}); await sleep(1000 * (attempt + 1)); continue; }
      if (res.status === 401) throw new Stop(`Cloudsmith rejected the API key (HTTP 401 from ${new URL(url).host}). Check CLOUDSMITH_API_KEY or the credentials.ini key, and that it can read ${repo}`);
      return res;
    }
  }
  async function pool(items, fn) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(8, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
  }
  const apiJson = async (url) => {
    const res = await get(url, { 'X-Api-Key': KEY, Accept: 'application/json' });
    if (!res.ok) throw new Stop(`Cloudsmith API ${url.replace(api, '')} answered HTTP ${res.status}`);
    return res.json();
  };
  const record = async (p) => {
    const query = `name:"${p.name}" AND version:"${p.version}"`;
    const rows = await apiJson(`${api}/v1/packages/${repo}/?page_size=100&query=${encodeURIComponent(query)}`);
    return rows.find((r) => r.name === p.name && r.version === p.version);
  };
  const listAll = async (query) => {
    const rows = [];
    for (let page = 1; ; page++) {
      const batch = await apiJson(`${api}/v1/packages/${repo}/?page_size=500&page=${page}&query=${encodeURIComponent(query)}`);
      rows.push(...batch);
      if (batch.length < 500) return rows;
    }
  };
  const quarantineReason = async (rec) => {
    let why = rec.status_reason || 'quarantined by a Cloudsmith policy';
    try {
      const scans = rec.vulnerability_scan_results_url ? await apiJson(rec.vulnerability_scan_results_url) : [];
      const s = scans[0];
      if (s && s.has_vulnerabilities) why += ` Scan found ${s.num_vulnerabilities} vulnerabilit${s.num_vulnerabilities === 1 ? 'y' : 'ies'}, highest severity ${s.max_severity}.`;
    } catch (e) { if (e instanceof Stop) throw e; }
    return why;
  };

  const results = new Map();
  try {
    // 1. Fetch each tarball through the registry, as npm ci does. A one-byte range
    // is enough for Cloudsmith to apply its policies and cache the package.
    await pool(list, async (p) => {
      const base = p.name.split('/').pop();
      const res = await get(`${registry}${p.name}/-/${base}-${p.version}.tgz`, { Authorization: `Bearer ${KEY}`, Range: 'bytes=0-0' });
      await res.arrayBuffer().catch(() => {});
      // Cloudsmith redirects a package it already has to /npm/<name>/<version>/.
      const known = res.url.includes(`/npm/${p.name}/${p.version}/`);
      results.set(`${p.name}@${p.version}`, { ...p, http: res.status, known });
    });
    // 2. Name why each refused download was refused.
    for (const r of results.values()) {
      if (r.http === 200 || r.http === 206) { r.outcome = 'served'; continue; }
      if (r.http === 404) { r.outcome = 'not-found'; r.reason = `not in ${repo} or its upstreams (HTTP 404)`; continue; }
      if (r.http !== 403) { r.outcome = 'error'; r.reason = `Cloudsmith answered HTTP ${r.http}`; continue; }
      const rec = await record(r);
      if (rec && rec.is_quarantined) { r.outcome = 'quarantined'; r.reason = await quarantineReason(rec); }
      else { r.outcome = 'blocked'; r.reason = 'Cloudsmith refused the download (HTTP 403). A deny policy blocks this package version'; }
    }
    // 3. Vulnerability policies act once Cloudsmith has scanned a newly cached
    // package, after its first download. Wait for each served package to settle.
    // A package Cloudsmith already had redirects to its own copy; any other is
    // looked up one by one until Cloudsmith has a record of it. Then two listings
    // per round (packages still being scanned, quarantined packages) cover the rest.
    let pending = [...results.values()].filter((r) => r.outcome === 'served');
    const deadline = Date.now() + wait * 1000;
    if (wait > 0) log(`Waiting up to ${wait}s for Cloudsmith to scan ${plural(pending.length)}`);
    while (wait > 0 && pending.length) {
      await pool(pending.filter((r) => !r.known), async (r) => {
        const rec = await record(r);
        r.cloudsmith_status = rec ? `${rec.status_str}, ${rec.security_scan_status}` : 'not cached yet';
        if (rec) Object.assign(r, { known: true, scanning: !(rec.status_str === 'Completed' && /no vulnerabilities/i.test(rec.security_scan_status || '')) });
      });
      if (pending.some((r) => r.known)) {
        const scanning = new Map((await listAll('~status:completed AND ~status:quarantined')).map((x) => [`${x.name}@${x.version}`, x]));
        const quarantined = new Map((await listAll('status:quarantined')).map((x) => [`${x.name}@${x.version}`, x]));
        for (const r of pending.filter((x) => x.known)) {
          const key = `${r.name}@${r.version}`;
          if (quarantined.has(key)) { r.outcome = 'quarantined'; r.reason = await quarantineReason(quarantined.get(key)); }
          else if (scanning.has(key)) { const x = scanning.get(key); r.scanning = true; r.cleared = false; r.cloudsmith_status = `${x.status_str}, ${x.security_scan_status}`; }
          // A scan that just finished is followed by the policy decision: give it one more look.
          else if (!r.scanning || r.cleared) { r.outcome = 'allowed'; r.cloudsmith_status = 'Completed'; }
          else r.cleared = true;
        }
      }
      pending = pending.filter((r) => r.outcome === 'served');
      if (!pending.length || Date.now() >= deadline) break;
      await sleep(Math.min(5000, Math.max(0, deadline - Date.now())));
    }
  } catch (e) {
    if (e instanceof Stop) return finish(redact(e.message), [...results.values()]);
    throw e;
  }

  // ── Result ──────────────────────────────────────────────────────────────────
  const all = [...results.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  const count = (o) => all.filter((r) => r.outcome === o).length;
  out.counts = { allowed: count('allowed') + (wait === 0 ? count('served') : 0), blocked: count('blocked'), quarantined: count('quarantined'), not_found: count('not-found'), error: count('error'), scan_pending: wait > 0 ? count('served') : 0 };
  out.violations = all.filter((r) => ['blocked', 'quarantined', 'not-found', 'error'].includes(r.outcome))
    .map((r) => ({ package: r.name, version: r.version, outcome: r.outcome, reason: r.reason }));
  out.pending = all.filter((r) => r.outcome === 'served').map((r) => ({ package: r.name, version: r.version, cloudsmith_status: r.cloudsmith_status }));
  for (const v of out.violations) log(`FAIL ${v.package}@${v.version} ${v.outcome}: ${v.reason}`);
  if (wait === 0) {
    if (out.pending.length) out.note = `HARNESS_CLOUDSMITH_SCAN_WAIT=0: did not wait for Cloudsmith's scan of ${plural(out.pending.length)}, so a vulnerability quarantine after this run is not caught`;
    out.pending = [];
  } else if (out.pending.length) {
    for (const p of out.pending) log(`PENDING ${p.package}@${p.version}: ${p.cloudsmith_status}`);
    out.note = `Cloudsmith was still scanning ${plural(out.pending.length)} after ${wait}s (HARNESS_CLOUDSMITH_SCAN_WAIT). Run the stage again once the scan finishes`;
  }
  out.outcome = out.violations.length || out.pending.length ? 'failed' : 'passed';
  out.status = out.outcome === 'passed' ? 'pass' : 'fail';
  log(`${out.checked} checked: ${out.counts.allowed} allowed, ${out.counts.blocked} blocked, ${out.counts.quarantined} quarantined, ${out.counts.not_found} not found, ${out.pending.length} still scanning`);
  finish(undefined, all.map(({ known, scanning, cleared, ...r }) => r));
})().catch((e) => finish(redact(`Unexpected error: ${e && e.stack || e}`)));
JS
