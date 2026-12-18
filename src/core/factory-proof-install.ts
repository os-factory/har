import * as path from 'path';
import {
  installedPrefixPackageVersion,
  installIntoPrefix,
  prefixBin,
  prefixInstallChange,
  PrefixInstallChange,
  prefixNeedsInstall,
  pinPrefixDependency,
} from './prefix-package';

/**
 * The factory-proof version HAR installs under `~/.har/factory-proof`: the one
 * place to change it. 0.4.1 reports and skips a statement for another tree or
 * commit (one `notes.rewriteRef` copied onto a rebased commit) instead of
 * failing the commit on it. 0.4.0 fetches the remote's notes into a tracking ref
 * (`refs/notes/remotes/<remote>/factory`) rather than over `refs/notes/factory`,
 * and adds `git factory sync`, which fetches, merges and pushes them; 0.3.0 has
 * carried proofs (`git factory carry`, `verify --accept-carried`); 0.2.0 renamed
 * `environment.trust`.
 */
export const FACTORY_PROOF_VERSION = '0.4.1';

/** Pinned npm package HAR installs. */
export const FACTORY_PROOF_PACKAGE = `@osfactory/factory-proof@${FACTORY_PROOF_VERSION}`;

/**
 * Environment override for the package spec HAR installs: any spec the package
 * manager accepts (`@osfactory/factory-proof@0.4.0`, a local `.tgz`, a
 * directory). For testing an unreleased build; unset, HAR installs the pin.
 */
export const FACTORY_PROOF_PACKAGE_ENV = 'HAR_FACTORY_PROOF_PACKAGE';

/** Where HAR installs factory-proof (default `~/.har/factory-proof`). */
export const FACTORY_PROOF_HOME_ENV = 'HAR_FACTORY_PROOF_HOME';

export function factoryProofPackageSpec(env: NodeJS.ProcessEnv = process.env): string {
  return env[FACTORY_PROOF_PACKAGE_ENV]?.trim() || FACTORY_PROOF_PACKAGE;
}

/**
 * Where HAR installs factory-proof: `HAR_FACTORY_PROOF_HOME`, else
 * `<HOME>/.har/factory-proof` from the given environment, else null (no managed
 * install is used). Read from `env` rather than the OS, so a caller resolving
 * against a restricted environment never picks up the user's install.
 */
export function getFactoryProofHome(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env[FACTORY_PROOF_HOME_ENV]?.trim();
  if (explicit) return path.resolve(explicit);
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  return home ? path.join(home, '.har', 'factory-proof') : null;
}

/** The `git-factory` HAR installs (it may not exist), or null without a home. */
export function managedFactoryProofBin(env: NodeJS.ProcessEnv = process.env): string | null {
  const home = getFactoryProofHome(env);
  return home ? prefixBin(home, 'git-factory') : null;
}

/** Whether the managed install is missing the pin (or the override). */
export function factoryProofNeedsInstall(env: NodeJS.ProcessEnv = process.env): boolean {
  const home = getFactoryProofHome(env);
  if (!home) return false;
  return prefixNeedsInstall({
    home,
    name: FACTORY_PROOF_PACKAGE_NAME,
    spec: factoryProofPackageSpec(env),
    pinnedSpec: FACTORY_PROOF_PACKAGE,
  });
}

/** npm name of the package {@link FACTORY_PROOF_PACKAGE} pins. */
export const FACTORY_PROOF_PACKAGE_NAME = '@osfactory/factory-proof';

export type InstallFactoryProofResult =
  | { status: 'current'; bin: string; version: string | null }
  | {
      status: 'installed';
      bin: string;
      spec: string;
      change: PrefixInstallChange;
      version: string | null;
      previousVersion: string | null;
    }
  | { status: 'failed'; detail: string };

/** Install the pinned factory-proof under `~/.har/factory-proof` when it is not there yet. Never throws. */
export function installManagedFactoryProof(env: NodeJS.ProcessEnv = process.env): InstallFactoryProofResult {
  const home = getFactoryProofHome(env);
  const bin = managedFactoryProofBin(env);
  if (!home || !bin)
    return {
      status: 'failed',
      detail: 'no home directory to install @osfactory/factory-proof into',
    };
  if (!factoryProofNeedsInstall(env)) {
    pinPrefixDependency(home, FACTORY_PROOF_PACKAGE_NAME);
    return { status: 'current', bin, version: installedPrefixPackageVersion(home, FACTORY_PROOF_PACKAGE_NAME) };
  }
  const spec = factoryProofPackageSpec(env);
  const installed = installIntoPrefix(home, spec, 'git-factory', FACTORY_PROOF_PACKAGE_NAME);
  if (!installed.ok) return { status: 'failed', detail: installed.detail };
  return {
    status: 'installed',
    bin,
    spec,
    change: prefixInstallChange(installed.previousVersion, installed.version),
    version: installed.version,
    previousVersion: installed.previousVersion,
  };
}
