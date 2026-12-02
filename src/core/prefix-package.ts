import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * A pinned npm package HAR installs into a private prefix under `~/.har`
 * (`<home>/node_modules`), so the version is HAR's choice and not whatever a
 * global install happens to hold. Used for `@osfactory/otel-hook` and
 * `@osfactory/factory-proof`.
 */

/** Records the spec of the last install, so a changed override reinstalls. */
const INSTALLED_SPEC_FILE = '.har-package-spec';

const INSTALL_TIMEOUT_MS = 180_000;

export function commandExists(command: string): boolean {
  const result = spawnSync('sh', ['-c', `command -v ${JSON.stringify(command)}`], {
    encoding: 'utf8',
  });
  return result.status === 0 && Boolean(result.stdout?.trim());
}

/** `<home>/node_modules/.bin/<bin>`. */
export function prefixBin(home: string, bin: string): string {
  return path.join(home, 'node_modules', '.bin', bin);
}

/** The version in `<home>/node_modules/<name>/package.json`, or null. */
export function installedPrefixPackageVersion(home: string, name: string): string | null {
  try {
    const pkgPath = path.join(home, 'node_modules', ...name.split('/'), 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      version?: string;
    };
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

export function readInstalledPrefixSpec(home: string): string | null {
  try {
    return fs.readFileSync(path.join(home, INSTALLED_SPEC_FILE), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export function recordInstalledPrefixSpec(home: string, spec: string): void {
  try {
    fs.writeFileSync(path.join(home, INSTALLED_SPEC_FILE), `${spec}\n`);
  } catch {
    // best-effort: a missing record only means the next run reinstalls
  }
}

/** The version part of `@scope/name@X.Y.Z` (split on the last `@`). */
export function pinnedPackageVersion(pinnedSpec: string): string {
  const at = pinnedSpec.lastIndexOf('@');
  return at > 0 ? pinnedSpec.slice(at + 1) : pinnedSpec;
}

/**
 * Whether the prefix needs a (re)install. The pin is checked by the installed
 * version; an override, whose version HAR cannot know up front, by the spec
 * recorded at install time. Switching between them reinstalls.
 */
export function prefixNeedsInstall(options: { home: string; name: string; spec: string; pinnedSpec: string }): boolean {
  const recorded = readInstalledPrefixSpec(options.home);
  if (options.spec !== options.pinnedSpec) return recorded !== options.spec;
  if (recorded !== null && recorded !== options.spec) return true;
  return installedPrefixPackageVersion(options.home, options.name) !== pinnedPackageVersion(options.pinnedSpec);
}

/**
 * Installer for the prefix, in preference order. Each writes into
 * `home/node_modules/.bin`, so a machine with any one of them works — npm is
 * not a hard requirement.
 */
function resolvePrefixInstaller(home: string, spec: string): { command: string; args: string[] } | null {
  const candidates: Array<{ command: string; args: string[] }> = [
    {
      command: 'npm',
      args: ['install', '--prefix', home, '--no-fund', '--no-audit', spec],
    },
    { command: 'bun', args: ['add', '--cwd', home, spec] },
    { command: 'pnpm', args: ['add', '--dir', home, spec] },
  ];
  return candidates.find((candidate) => commandExists(candidate.command)) ?? null;
}

/** Install `spec` into `home` and check that `bin` landed. Never throws. */
export function installIntoPrefix(home: string, spec: string, bin: string): { ok: boolean; detail: string } {
  try {
    fs.mkdirSync(home, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      detail: `cannot create ${home}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const installer = resolvePrefixInstaller(home, spec);
  if (!installer) {
    return {
      ok: false,
      detail: `no package manager found; install Node.js or bun to use ${spec}`,
    };
  }
  const described = `${installer.command} ${installer.args.join(' ')}`;
  const result = spawnSync(installer.command, installer.args, {
    encoding: 'utf8',
    timeout: INSTALL_TIMEOUT_MS,
  });
  if (result.status === 0 && fs.existsSync(prefixBin(home, bin))) {
    recordInstalledPrefixSpec(home, spec);
    return { ok: true, detail: described };
  }
  return {
    ok: false,
    detail: `${described} failed: ${(result.stderr || result.stdout || result.error?.message || '').trim().slice(0, 400)}`,
  };
}
