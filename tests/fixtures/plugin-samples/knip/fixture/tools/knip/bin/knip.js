#!/usr/bin/env node
'use strict';
// Stand-in for the Knip CLI, for the plugin-ready samples: they must not
// download Knip. It follows what knip 6.57.0 and 5.88.1 were seen to do on
// small projects: the options, the exit codes (0 clean or within --max-issues,
// 1 issues or hints treated as errors or an unknown option, 2 a config or
// input error), the symbols and json reporters and their JSON shapes (Knip 6
// lists issues per file; Knip 5 lists unused files apart and has no
// --output-file). Its own package.json version picks the major.
// The analysis is a small model of Knip's on plain ES modules under src/:
// entries are knip.json "entry", else package.json "main", plus *.test.js
// outside --production; imports are followed with a regex.
const fs = require('fs');
const path = require('path');

const VERSION = require('../package.json').version;
const V5 = VERSION.startsWith('5.');
const say = (s) => process.stdout.write(s + '\n');
const err = (s) => process.stderr.write(s + '\n');
const die = (msg, code) => { err('ERROR: ' + msg); say('\nRun `knip --help` or visit https://knip.dev for help'); process.exit(code); };

const TYPES = V5
  ? ['files', 'dependencies', 'devDependencies', 'optionalPeerDependencies', 'unlisted', 'binaries', 'unresolved', 'exports', 'nsExports', 'types', 'nsTypes', 'enumMembers', 'classMembers', 'duplicates', 'catalog']
  : ['files', 'subpaths', 'dependencies', 'devDependencies', 'optionalPeerDependencies', 'unlisted', 'binaries', 'unresolved', 'exports', 'nsExports', 'types', 'nsTypes', 'enumMembers', 'namespaceMembers', 'duplicates', 'catalog', 'catalogReferences', 'cycles'];
const BOOL = ['-n', '--no-progress', '-p', '--production', '-s', '--strict', '--include-entry-exports', '--treat-config-hints-as-errors',
  '--treat-tag-hints-as-errors', '--no-config-hints', '--no-tag-hints', '--cache', '--no-gitignore', '--dependencies', '--exports', '--files', '--no-exit-code'];
const VALUE = ['--reporter', '-c', '--config', '--include', '--exclude', '-W', '--workspace', '--tags', '--max-issues', '--max-show-issues', '-t', '--tsConfig']
  .concat(V5 ? [] : ['--output-file']);
const help = () => {
  say('✂️  Find unused dependencies, exports and files in your JavaScript and TypeScript projects\n\nUsage: knip [options]\n');
  say('  -c, --config [file]  Configuration file path\n  -p, --production  Analyze only production source files\n  -s, --strict  Consider only direct dependencies');
  say('  -W, --workspace [filter]  Filter workspaces\n      --include  Include provided issue type(s)\n      --exclude  Exclude provided issue type(s) from report\n      --tags  Include or exclude tagged exports');
  say('      --reporter  Select reporter (default: symbols), can be repeated' + (V5 ? '' : '\n      --output-file  Write reporter output to a file instead of stdout ([reporter=]path), can be repeated'));
  say('      --treat-config-hints-as-errors  Exit with non-zero code (1) if there are any configuration hints\n      --max-issues  Maximum number of total issues before non-zero exit code (default: 0)\n      --no-exit-code  Always exit with code zero (0)');
};

// ── Options ──
const opt = { reporter: [], include: [], exclude: [], workspace: [], tags: [], outputFile: [] };
const SHORT = { '-n': 'no-progress', '-p': 'production', '-s': 'strict' };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-V' || a === '--version') { say(VERSION); process.exit(0); }
  if (a === '-h' || a === '--help') { help(); process.exit(0); }
  const [name, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
  if (BOOL.includes(name)) { opt[SHORT[name] || name.replace(/^-+/, '')] = true; continue; }
  if (!VALUE.includes(name)) { err(`Unknown option '${a}'`); say(''); help(); process.exit(1); }
  const value = inline !== undefined ? inline : argv[++i];
  const key = { '-c': 'config', '--config': 'config', '-W': 'workspace', '--workspace': 'workspace', '--output-file': 'outputFile', '-t': 'tsConfig' }[name] || name.slice(2);
  if (Array.isArray(opt[key])) opt[key].push(...(['include', 'exclude', 'reporter'].includes(key) ? value.split(',') : [value]));
  else opt[key] = value;
}
const strict = !!opt.strict;
const production = !!opt.production || strict;
if (opt.dependencies) opt.include.push('dependencies', 'unlisted', 'binaries', 'unresolved', 'catalog');
if (opt.exports) opt.include.push('exports', 'nsExports', 'types', 'nsTypes', 'enumMembers', 'duplicates');
if (opt.files) opt.include.push('files');
for (const t of [...opt.include, ...opt.exclude]) if (!TYPES.includes(t)) die('Invalid issue type: ' + t, 2);
const reporters = opt.reporter.length ? opt.reporter : ['symbols'];

// ── Config ──
const cwd = process.cwd();
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const pkg = readJson(path.join(cwd, 'package.json'));
let config = {};
let configName = 'package.json';
if (opt.config) {
  if (!fs.existsSync(path.join(cwd, opt.config))) die(`Unable to find ${opt.config} or package.json#knip`, 2);
  configName = opt.config;
} else {
  configName = ['knip.json', 'knip.jsonc', '.knip.json', '.knip.jsonc'].find((n) => fs.existsSync(path.join(cwd, n))) || 'package.json';
}
if (configName === 'package.json') config = pkg.knip || {};
else {
  const file = path.join(cwd, configName);
  try { config = readJson(file); } catch { err(`ERROR: Error loading ${file}\nReason: Error parsing ${file}`); say('Configuration file load error? Visit https://knip.dev/reference/known-issues'); process.exit(2); }
}
const unknownKeys = Object.keys(config).filter((k) => !['$schema', 'entry', 'project', 'ignore', 'ignoreDependencies', 'workspaces'].includes(k));
if (unknownKeys.length) { err(`ERROR: Invalid input (unrecognized_keys: ${unknownKeys.join(', ')})`); process.exit(2); }

// ── Analysis ──
const walk = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [])
  .flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(path.join(dir, e.name))) : [path.join(dir, e.name)]));
const matches = (rel, pattern) => (pattern.endsWith('/**') ? rel.startsWith(pattern.slice(0, -2)) : rel === pattern);
const lineCol = (text, index) => { const before = text.slice(0, index).split('\n'); return { line: before.length, col: before[before.length - 1].length + 1, pos: index }; };
const issues = [];
const report = (type, file, item) => issues.push({ type, file, item });
const hints = [];
for (const p of config.ignore || []) if (!walk(path.join(cwd, 'src')).some((f) => matches(path.relative(cwd, f), p))) hints.push(`${p}  Remove from ${configName} → ignore (no matches)`);
for (const d of config.ignoreDependencies || []) if (!(pkg.dependencies || {})[d] && !(pkg.devDependencies || {})[d]) hints.push(`${d}  Remove from ${configName} → ignoreDependencies`);

const projects = [{ dir: '.', pkg }];
for (const glob of pkg.workspaces || []) {
  const base = glob.replace(/\/\*$/, '');
  for (const name of fs.existsSync(path.join(cwd, base)) ? fs.readdirSync(path.join(cwd, base)) : []) {
    const dir = path.join(base, name);
    if (fs.existsSync(path.join(cwd, dir, 'package.json'))) projects.push({ dir, pkg: readJson(path.join(cwd, dir, 'package.json')) });
  }
}
const selected = opt.workspace.length ? projects.filter((p) => opt.workspace.some((w) => w === p.dir || w === p.pkg.name)) : projects;
for (const proj of selected) {
  const root = path.join(cwd, proj.dir);
  const rel = (f) => path.relative(cwd, f);
  // With no project patterns Knip checks every JS file in the repo; here that adds .har/.
  const extra = proj.dir === '.' && !config.project ? walk(path.join(root, '.har')).filter((f) => /\.[cm]?js$/.test(f)) : [];
  const sources = walk(path.join(root, 'src')).concat(extra).filter((f) => /\.[cm]?js$/.test(f) && !(config.ignore || []).some((p) => matches(rel(f), p)));
  const isTest = (f) => f.endsWith('.test.js');
  const entries = (proj.dir === '.' && config.entry ? config.entry : [proj.pkg.main || 'src/index.js']).map((e) => path.join(root, e))
    .concat(production ? [] : sources.filter(isTest));
  const deps = Object.keys(proj.pkg.dependencies || {});
  const devDeps = Object.keys(proj.pkg.devDependencies || {});
  const used = new Set();
  const importedNames = new Map();
  const reached = new Set();
  const queue = entries.filter((f) => fs.existsSync(f));
  while (queue.length) {
    const file = queue.shift();
    if (reached.has(file)) continue;
    reached.add(file);
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(?:import|export)\s*(?:\{([^}]*)\}|[\w*\s]+)?\s*(?:from\s*)?['"]([^'"]+)['"]/g)) {
      const spec = m[2];
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('.')) {
        const target = path.resolve(path.dirname(file), spec);
        if (!fs.existsSync(target)) { report('unresolved', rel(file), { name: spec, ...lineCol(text, m.index + m[0].indexOf(spec)) }); continue; }
        for (const n of (m[1] || '').split(',').map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
          importedNames.set(target, (importedNames.get(target) || new Set()).add(n));
        }
        queue.push(target);
        continue;
      }
      const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
      used.add(name);
      const listed = deps.includes(name) || (!strict && devDeps.includes(name));
      if (!listed) report('unlisted', rel(file), { name, ...lineCol(text, m.index + m[0].indexOf(spec)) });
    }
  }
  for (const f of sources) if (!reached.has(f) && !(production && isTest(f))) report('files', rel(f), { name: rel(f) });
  const entrySet = new Set(entries);
  for (const f of reached) {
    if (entrySet.has(f) && !opt['include-entry-exports']) continue;
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(/(?:\/\*\*\s*@(\w+)\s*\*\/\s*)?export\s+(?:async\s+)?(?:function|const|let|class)\s+(\w+)/g)) {
      const tag = m[1];
      if (tag === 'public' || (tag && opt.tags.includes('-' + tag))) continue;
      if (!(importedNames.get(f) || new Set()).has(m[2])) report('exports', rel(f), { name: m[2], ...lineCol(text, m.index + m[0].lastIndexOf(m[2])) });
    }
  }
  const pkgFile = path.join(proj.dir, 'package.json').replace(/^\.\//, '');
  const pkgText = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
  const at = (name) => lineCol(pkgText, pkgText.indexOf(`"${name}"`) + 1);
  const ignoredDeps = config.ignoreDependencies || [];
  for (const d of deps) if (!used.has(d) && !ignoredDeps.includes(d)) report('dependencies', pkgFile, { name: d, ...at(d) });
  const scripts = Object.values(proj.pkg.scripts || {}).join(' ');
  if (!production) for (const d of devDeps) if (d !== 'knip' && !used.has(d) && !ignoredDeps.includes(d) && !scripts.includes(d)) report('devDependencies', pkgFile, { name: d, ...at(d) });
}

const shown = issues.filter((i) => (!opt.include.length || opt.include.includes(i.type)) && !opt.exclude.includes(i.type));

// ── Reporters ──
const json = () => {
  const byFile = new Map();
  const files = [];
  for (const i of shown) {
    if (V5 && i.type === 'files') { files.push(i.file); continue; }
    if (!byFile.has(i.file)) byFile.set(i.file, Object.fromEntries([['file', i.file], ...TYPES.filter((t) => !(V5 && t === 'files')).map((t) => [t, V5 && /Members$/.test(t) ? {} : []])]));
    byFile.get(i.file)[i.type].push(V5 && i.type === 'files' ? i.file : i.item);
  }
  return JSON.stringify(V5 ? { files, issues: [...byFile.values()] } : { issues: [...byFile.values()], suppressed: [] });
};
const TITLES = { files: 'Unused files', dependencies: 'Unused dependencies', devDependencies: 'Unused devDependencies', unlisted: 'Unlisted dependencies', unresolved: 'Unresolved imports', exports: 'Unused exports' };
for (const r of reporters) {
  const out = opt.outputFile.map((o) => o.split('=')).find(([name]) => name === r);
  if (r === 'json') {
    if (out) fs.writeFileSync(out[1], json() + '\n');
    else say(json());
  } else if (r === 'symbols') {
    for (const type of Object.keys(TITLES)) {
      const list = shown.filter((i) => i.type === type);
      if (!list.length) continue;
      say(`${TITLES[type]} (${list.length})`);
      for (const i of list) say(type === 'files' ? i.file : `${i.item.name}  ${i.file}${i.item.line ? `:${i.item.line}:${i.item.col}` : ''}`);
    }
    if (hints.length && !opt['no-config-hints']) { err(`Configuration hints (${hints.length})`); for (const h of hints) err(h); }
  }
}
if (opt['no-exit-code']) process.exit(0);
if (opt['treat-config-hints-as-errors'] && hints.length) process.exit(1);
process.exit(shown.length > Number(opt['max-issues'] || 0) ? 1 : 0);
