import * as fs from 'fs';
import * as path from 'path';
import { getHarnessDir } from './manifest';
import {
  HarnessEnvValidation,
  parseHarnessEnvSource,
  validateHarnessEnvSource,
} from './schema';
import { pluginEnvSettings } from './plugin-settings';

export function readHarnessEnv(repoPath: string): Record<string, string> {
  const envPath = path.join(getHarnessDir(repoPath), 'harness.env');
  if (!fs.existsSync(envPath)) return {};
  return parseHarnessEnvSource(fs.readFileSync(envPath, 'utf8')).values;
}

/**
 * Read harness.env through the 1.0 contract: pure KEY=value config validated
 * against HarnessEnvSchema. Returns null when the file does not exist.
 * Consumed by validation and `har env doctor` (#232).
 */
export function readValidatedHarnessEnv(repoPath: string): HarnessEnvValidation | null {
  const envPath = path.join(getHarnessDir(repoPath), 'harness.env');
  if (!fs.existsSync(envPath)) return null;
  return validateHarnessEnvSource(fs.readFileSync(envPath, 'utf8'), pluginEnvSettings(repoPath));
}

export function parseHarnessEnvInt(
  env: Record<string, string>,
  key: string,
): number | undefined {
  const raw = env[key];
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value)) return undefined;
  return value;
}

/**
 * Set `KEY=value` in `.har/harness.env`: replaces every existing assignment of
 * the key (`export KEY=…` too) with one line in place of the first, else
 * appends it. Every other line is kept as is. Returns the file written.
 */
export function setHarnessEnvValue(repoPath: string, key: string, value: string): string {
  const envPath = path.join(getHarnessDir(repoPath), 'harness.env');
  const source = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const assignment = new RegExp(`^\\s*(?:export\\s+)?${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
  const lines = source.split('\n');
  let replaced = false;
  const next = lines.flatMap((line) => {
    if (!assignment.test(line)) return [line];
    if (replaced) return [];
    replaced = true;
    return [`${key}=${value}`];
  });
  let content = next.join('\n');
  if (!replaced) content = `${content}${content === '' || content.endsWith('\n') ? '' : '\n'}${key}=${value}\n`;
  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  fs.writeFileSync(envPath, content);
  return envPath;
}
