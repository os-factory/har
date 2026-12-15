import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { clipboardAvailable, copyTextToClipboard } from '../utils/clipboard';
import { writeFileSafe } from '../utils/file-ops';
import { getLinePrefix, info, success, warn } from '../utils/logging';
import { resolveTemplateFile } from '../utils/paths';
import { getHarnessDir } from './manifest';
import type { HarnessProfile } from './generator';
import {
  formatMaintainBundlePromptSection,
  type MaintainBundleReport,
} from './maintain-bundle';

export const ADAPTATION_PROMPT_FILE = 'ADAPT-PROMPT.md';

// Profile hints describe harness mechanics only — keep them independent of optional
// verification plugins (Playwright, Semgrep, RocketSim, etc.). Plugin choice belongs
// in plugin docs and repo-specific AGENTS.md, not in these init prompt hints.
const PROFILE_HINTS: Record<HarnessProfile, string> = {
  default:
    'Web app profile (SaaS/full-stack) — Docker Compose for shared infra (HARNESS_INFRA_SERVICES), PM2 for the primary application only, git worktree per agent slot by default. Launch provisions toolchain via harness.env (HARNESS_ECOSYSTEM, HARNESS_INSTALL_CMD) and writes paths to .env.agent.<id>. Identify the primary app agents modify; run supporting services shared.',
  cli:
    'CLI/library profile (typical SWE-bench) — no PM2. Optional Docker Compose via HARNESS_INFRA_SERVICES. Git worktree by default. Launch provisions toolchain declaratively (HARNESS_ECOSYSTEM auto-detects common ecosystems); verify must use resolved tool paths from .env.agent.<id>, never hardcoded interpreter or package-manager paths.',
  light:
    'Light profile — static checks and unit tests only; starts nothing. No PM2, no Docker Compose, no port lanes. Git worktree by default. Launch provisions toolchain via harness.env (HARNESS_ECOSYSTEM, HARNESS_INSTALL_CMD) and writes paths to .env.agent.<id>. Keep verification static: quick = typecheck/compile + lint (+ security scanners), full = quick + fast unit tests that need no running service. Do NOT add launch, infra, PM2, compose, health-check or browser stages, and skip the supporting-services step — services the code depends on are out of scope here; a repo that needs them belongs on the default profile.',
  ios:
    'iOS mobile app profile — xcodebuild + iOS Simulator in an isolated git worktree. Set HARNESS_XCODE_SCHEME, workspace/project, HARNESS_SIMULATOR_NAME, HARNESS_BUNDLE_ID. Launch writes XCODEBUILD_BIN to .env.agent.<id>; verify uses it.',
};

function loadTemplate(name: string): string {
  const filePath = resolveTemplateFile(name);
  if (!filePath) {
    throw new Error(`Adaptation prompt template not found: ${name}. Run npm run build.`);
  }
  return fs.readFileSync(filePath, 'utf8');
}

function applyProfilePlaceholders(content: string, profile: HarnessProfile): string {
  return content
    .replace(/\{\{PROFILE\}\}/g, profile)
    .replace(/\{\{PROFILE_HINT\}\}/g, PROFILE_HINTS[profile]);
}

export function buildInitAdaptationPrompt(_repoPath: string, profile: HarnessProfile): string {
  return applyProfilePlaceholders(loadTemplate('adaptation-prompt-init.md'), profile);
}

export function buildMaintainAdaptationPrompt(
  _repoPath: string,
  bundleReport?: MaintainBundleReport,
): string {
  const template = loadTemplate('adaptation-prompt-maintain.md');
  const section = bundleReport
    ? formatMaintainBundlePromptSection(bundleReport)
    : [
        '## Step 0 — Read the maintenance bundle',
        '',
        'Open `.har/maintain/README.md` and `.har/maintain/drift-report.json`.',
        'All reference templates are under `.har/maintain/templates/`.',
        'Do **not** read files from the globally installed har package.',
        '',
      ].join('\n');
  return template.replace('{{MAINTAIN_BUNDLE_SECTION}}', section);
}

export function writeAdaptationPrompt(repoPath: string, content: string): string {
  const harnessDir = getHarnessDir(repoPath);
  const filePath = path.join(harnessDir, ADAPTATION_PROMPT_FILE);
  writeFileSafe(filePath, content);
  return filePath;
}

export function printAdaptationPrompt(content: string): void {
  const border = '─'.repeat(60);
  process.stderr.write('\n');
  process.stderr.write(`${border}\n`);
  for (const line of content.split('\n')) {
    process.stderr.write(`${line}\n`);
  }
  process.stderr.write(`${border}\n`);
  process.stderr.write('\n');
}

function askYesNo(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    process.stderr.write(`${getLinePrefix()}${question} `);
    rl.once('line', (answer) => {
      rl.close();
      const trimmed = answer.trim();
      resolve(trimmed === '' || /^y(es)?$/i.test(trimmed));
    });
  });
}

export interface OfferClipboardCopyOptions {
  /** `--yes`: never copy, never ask; print where the prompt is. */
  autoYes?: boolean;
  /** Where the prompt was saved, for the skip/fallback messages. */
  fileLabel?: string;
  /** What the prompt is, in the question and the confirmation ("maintenance prompt"). */
  noun?: string;
}

/**
 * Offer to copy the adaptation prompt so the user can paste it into a coding agent.
 * Interactive TTY: prompt [Y/n]. With autoYes (`--yes`): no copy, the file path. Non-TTY: skip.
 */
export async function offerAdaptationPromptClipboard(
  content: string,
  options: OfferClipboardCopyOptions = {},
): Promise<boolean> {
  const fileLabel = options.fileLabel ?? `.har/${ADAPTATION_PROMPT_FILE}`;
  // --yes never touches the clipboard: it points to the file.
  if (options.autoYes) {
    info(`--yes does not copy to the clipboard: the prompt is in ${fileLabel}`);
    return false;
  }
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  if (!interactive) {
    info(`Prompt also saved to ${fileLabel} (open or copy from there)`);
    return false;
  }

  // No display or no clipboard tool: asking would only end in a failure line.
  if (!clipboardAvailable()) {
    info(`No clipboard here (no display or clipboard tool): the prompt is in ${fileLabel}`);
    return false;
  }
  const noun = options.noun ?? 'adaptation prompt';
  const shouldCopy = await askYesNo(`Copy the ${noun} to the clipboard for your coding agent? [Y/n]`);
  if (!shouldCopy) {
    info(`Skipped clipboard copy — prompt is in ${fileLabel}`);
    return false;
  }

  const result = copyTextToClipboard(content);
  if (result.ok) {
    success(
      result.method === 'osc52'
        ? `Copied the ${noun} to the clipboard (terminal OSC 52) — paste it into your coding agent`
        : `Copied the ${noun} to the clipboard — paste it into your coding agent`,
    );
    return true;
  }

  warn(`Could not copy to clipboard: ${result.detail}`);
  info(`Open ${fileLabel} and paste that into your coding agent instead`);
  return false;
}
