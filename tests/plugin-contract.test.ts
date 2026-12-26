import * as fs from 'fs';
import * as path from 'path';

/**
 * Plugins only produce evidence (docs/.../guides/plugins.md#writing-a-plugin).
 * What a plugin tells the agent (nextSteps, sessionNotes) may only ask for
 * what its stage needs to produce that evidence, and a stage script never
 * publishes or hands off. What reaches a PR or a ticket is each team's call.
 *
 * Covers every bundled plugin found on disk, so a new plugin is checked
 * without editing this file. Manifests are read raw, so sessionNotes is
 * checked whether or not this HAR version's schema declares it.
 */

const PLUGINS_DIR = path.join(__dirname, '..', 'src', 'templates', 'plugins');

/** Handoff or publishing asks, in text shown to the agent. */
const AGENT_TEXT_FORBIDDEN: RegExp[] = [
  /\bPR\b/,
  /\b(pull|merge) request\b/i,
  /\bpaste\b/i,
  /\bpush\b/i,
  /\bgit commit\b/i,
  /\b(post|publish)\b/i,
  /\bcomment (on|in)\b/i,
  /\bhar env (complete|teardown)\b/,
  /\bhar_(complete|teardown)_environment\b/,
];

/** Commands and wording a stage script must never contain. */
const STAGE_SCRIPT_FORBIDDEN: RegExp[] = [
  /\bgit (push|commit|merge)\b/,
  /\bgh (pr|issue) (create|edit|comment|merge|close|review|ready)\b/,
  /\bgh api\b[^\n]*(-X|--method)\s*(POST|PATCH|PUT|DELETE)\b/,
  /\bhar env (complete|teardown)\b/,
  /\bapi\.(anthropic|openai)\.com\b/,
  /\bgenerativelanguage\.googleapis\.com\b/,
  /\b(pull|merge) request\b/i,
  /\b(paste|post|publish)\b[^\n]{0,60}\b(PR|pull request|description|ticket)\b/i,
];

const SCRIPT_EXT = /\.(sh|bash|cjs|mjs|js|ts|py)$/;

interface Manifest {
  id: string;
  nextSteps?: unknown;
  sessionNotes?: unknown;
  files?: Array<{ src: string; dest: string }>;
}

function bundledPlugins(): Array<{ dir: string; manifest: Manifest }> {
  return fs
    .readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(PLUGINS_DIR, entry.name))
    .filter((dir) => fs.existsSync(path.join(dir, 'template.manifest.json')))
    .map((dir) => ({
      dir,
      manifest: JSON.parse(fs.readFileSync(path.join(dir, 'template.manifest.json'), 'utf8')) as Manifest,
    }));
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function violations(text: string, patterns: RegExp[]): string[] {
  return patterns.filter((pattern) => pattern.test(text)).map((pattern) => `${pattern} in: ${text}`);
}

const plugins = bundledPlugins();

describe('plugin contract: plugins only produce evidence', () => {
  it('finds the bundled plugins', () => {
    expect(plugins.length).toBeGreaterThan(0);
  });

  it.each(plugins.map((p) => [p.manifest.id, p] as const))(
    '%s: nextSteps and sessionNotes ask for no handoff or publishing',
    (_id, plugin) => {
      const lines = [...strings(plugin.manifest.nextSteps), ...strings(plugin.manifest.sessionNotes)];
      expect(lines.flatMap((line) => violations(line, AGENT_TEXT_FORBIDDEN))).toEqual([]);
    },
  );

  it.each(plugins.map((p) => [p.manifest.id, p] as const))(
    '%s: stage scripts never publish, hand off or call a model',
    (_id, plugin) => {
      const scripts = (plugin.manifest.files ?? [])
        .filter((file) => file.dest.startsWith('.har/stages/') && SCRIPT_EXT.test(file.dest))
        .map((file) => path.join(plugin.dir, file.src));
      const found = scripts.flatMap((script) =>
        fs
          .readFileSync(script, 'utf8')
          .split('\n')
          .flatMap((line) => violations(line, STAGE_SCRIPT_FORBIDDEN))
          .map((v) => `${path.relative(PLUGINS_DIR, script)}: ${v}`),
      );
      expect(found).toEqual([]);
    },
  );

  // BE-4048: a folder in the main checkout is shared by every slot, so two slots
  // running the stage at once read and upload each other's reports.
  it.each(plugins.map((p) => [p.manifest.id, p] as const))(
    "%s: stage reports go to the slot's work dir",
    (_id, plugin) => {
      const found = (plugin.manifest.files ?? [])
        .filter((file) => file.dest.startsWith('.har/stages/') && SCRIPT_EXT.test(file.dest))
        .flatMap((file) =>
          fs
            .readFileSync(path.join(plugin.dir, file.src), 'utf8')
            .split('\n')
            .filter((line) => /^\s*ARTIFACT_DIR="[^"]*\.har\/artifacts/.test(line) && !/^\s*ARTIFACT_DIR="\$\{?WORK_DIR\b/.test(line))
            .map((line) => `${file.src}: ${line.trim()}`),
        );
      expect(found).toEqual([]);
    },
  );

  it('the stage skeleton for new plugins follows the same rules', () => {
    const skeleton = fs.readFileSync(path.join(PLUGINS_DIR, 'custom-stage-skeleton.sh'), 'utf8');
    expect(skeleton.split('\n').flatMap((line) => violations(line, STAGE_SCRIPT_FORBIDDEN))).toEqual([]);
  });

  it.each([
    path.join(PLUGINS_DIR, 'custom-stage-skeleton.sh'),
    path.join(PLUGINS_DIR, '..', 'lines', 'example-line', 'stages', 'example-gate.sh'),
  ])("%s writes its reports to the slot's work dir", (file) => {
    const dirs = fs.readFileSync(file, 'utf8').split('\n').filter((line) => /^\s*ARTIFACTS?_DIR=/.test(line));
    expect(dirs).toEqual([expect.stringMatching(/^ARTIFACTS_DIR="\$WORK_DIR\/\.har\/artifacts\//)]);
  });

  it('catches the wording that slipped through before', () => {
    const note = 'When you open the PR, paste .har/artifacts/ticket-review/report.md into the description.';
    expect(violations(note, AGENT_TEXT_FORBIDDEN).length).toBeGreaterThan(0);
    expect(violations('Paste report.md into the PR description', STAGE_SCRIPT_FORBIDDEN).length).toBeGreaterThan(0);
    expect(violations('gh pr comment 12 --body-file report.md', STAGE_SCRIPT_FORBIDDEN).length).toBeGreaterThan(0);
  });
});
