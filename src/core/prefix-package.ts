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
 * Pin `name` to its installed version in the prefix `package.json` when an
 * earlier HAR wrote a range there (`"^X.Y.Z"` or `"~X.Y.Z"` for the installed
 * X.Y.Z), so a prefix that is already current stops floating too. Anything
 * else (an exact version, a path, a tarball) is left as it is. Never throws.
 */
export function pinPrefixDependency(home: string, name: string): void {
  try {
    const version = installedPrefixPackageVersion(home, name);
    if (!version) return;
    const pkgPath = path.join(home, 'package.json');
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const pkg = JSON.parse(raw) as { dependencies?: Record<string, string> };
    const declared = pkg.dependencies?.[name];
    if (!pkg.dependencies || (declared !== `^${version}` && declared !== `~${version}`)) return;
    pkg.dependencies[name] = version;
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  } catch {
    // best-effort: an unpinned prefix still holds the right version today
  }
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
 * not a hard requirement. Each pins the exact version in the prefix
 * `package.json` (`"X.Y.Z"`, not `"^X.Y.Z"`), so a later install in that
 * prefix cannot float away from HAR's pin.
 */
export function prefixInstallerCandidates(home: string, spec: string): Array<{ command: string; args: string[] }> {
  return [
    {
      command: 'npm',
      args: ['install', '--prefix', home, '--save-exact', '--no-fund', '--no-audit', spec],
    },
    { command: 'bun', args: ['add', '--cwd', home, '--exact', spec] },
    { command: 'pnpm', args: ['add', '--dir', home, '--save-exact', spec] },
  ];
}

function resolvePrefixInstaller(home: string, spec: string): { command: string; args: string[] } | null {
  return prefixInstallerCandidates(home, spec).find((candidate) => commandExists(candidate.command)) ?? null;
}

export interface PrefixInstallResult {
  ok: boolean;
  detail: string;
  /** The version in the prefix before this install, or null when there was none. */
  previousVersion: string | null;
  /** The version in the prefix after a successful install (null on failure, or when unreadable). */
  version: string | null;
}

/**
 * Install `spec` into `home` and check that `bin` landed. `name` is the
 * package's name, read for the version before and after. Never throws.
 */
export function installIntoPrefix(home: string, spec: string, bin: string, name: string): PrefixInstallResult {
  const previousVersion = installedPrefixPackageVersion(home, name);
  const failed = (detail: string): PrefixInstallResult => ({ ok: false, detail, previousVersion, version: null });
  try {
    fs.mkdirSync(home, { recursive: true });
  } catch (err) {
    return failed(`cannot create ${home}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const installer = resolvePrefixInstaller(home, spec);
  if (!installer) {
    return failed(`no package manager found; install Node.js or bun to use ${spec}`);
  }
  const described = `${installer.command} ${installer.args.join(' ')}`;
  const result = spawnSync(installer.command, installer.args, {
    encoding: 'utf8',
    timeout: INSTALL_TIMEOUT_MS,
  });
  if (result.status === 0 && fs.existsSync(prefixBin(home, bin))) {
    recordInstalledPrefixSpec(home, spec);
    return { ok: true, detail: described, previousVersion, version: installedPrefixPackageVersion(home, name) };
  }
  return failed(
    `${described} failed: ${(result.stderr || result.stdout || result.error?.message || '').trim().slice(0, 400)}`,
  );
}

/**
 * What an install that ran did to a managed tool, for one banner line:
 * `installed` (nothing there before), `upgraded` (a different version before —
 * up or down, HAR follows its pin either way), `reinstalled` (the same version,
 * e.g. after an override was dropped).
 */
export type PrefixInstallChange = 'installed' | 'upgraded' | 'reinstalled';

export function prefixInstallChange(previousVersion: string | null, version: string | null): PrefixInstallChange {
  if (!previousVersion) return 'installed';
  return previousVersion === version ? 'reinstalled' : 'upgraded';
}

/**
 * `<label>: <version> (<state>)`, the one line a launch prints per managed
 * tool, e.g. `otel-hook: 0.15.0 (upgraded from 0.14.2)`.
 */
export function describeManagedToolVersion(
  label: string,
  state:
    | { change: 'current'; version: string | null }
    | { change: PrefixInstallChange; version: string | null; previousVersion: string | null },
): string {
  const version = state.version ?? 'unknown version';
  if (state.change === 'upgraded') return `${label}: ${version} (upgraded from ${state.previousVersion})`;
  return `${label}: ${version} (${state.change})`;
}
