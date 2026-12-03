import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import {
  FACTORY_PROOF_PACKAGE,
  factoryProofNeedsInstall,
  getFactoryProofHome,
  managedFactoryProofBin,
} from '../src/core/factory-proof-install';
import { describeEnsureFactoryProof, ensureFactoryProof, resolveFactoryProofBin } from '../src/core/proof';

const FAKE_BIN = path.join(__dirname, 'fixtures', 'factory-commits', 'fake-git-factory');

const dirs: string[] = [];
function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A managed prefix holding factory-proof at `version`, with the fake git-factory as its bin. */
function managedPrefix(version: string, spec?: string): string {
  const home = tmp('har-fp-home-');
  const pkgDir = path.join(home, 'node_modules', '@osfactory', 'factory-proof');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@osfactory/factory-proof', version }));
  const binDir = path.join(home, 'node_modules', '.bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.copyFileSync(FAKE_BIN, path.join(binDir, 'git-factory'));
  fs.chmodSync(path.join(binDir, 'git-factory'), 0o755);
  if (spec) fs.writeFileSync(path.join(home, '.har-package-spec'), `${spec}\n`);
  return home;
}

/** A local package that npm can install offline, whose git-factory is the fake one. */
function localFactoryProofPackage(): string {
  const dir = tmp('har-fp-pkg-');
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: '@osfactory/factory-proof',
      version: '0.4.0',
      bin: { 'git-factory': 'git-factory' },
    }),
  );
  fs.copyFileSync(FAKE_BIN, path.join(dir, 'git-factory'));
  fs.chmodSync(path.join(dir, 'git-factory'), 0o755);
  return dir;
}

function repo(harnessEnv?: string): string {
  const dir = tmp('har-fp-repo-');
  execSync('git init -q -b main', { cwd: dir });
  fs.mkdirSync(path.join(dir, '.har'));
  if (harnessEnv !== undefined) fs.writeFileSync(path.join(dir, '.har', 'harness.env'), harnessEnv);
  return dir;
}

describe('managed factory-proof', () => {
  it('pins factory-proof 0.4.0 (git factory sync)', () => {
    expect(FACTORY_PROOF_PACKAGE).toBe('@osfactory/factory-proof@0.4.0');
  });

  it('lives under HAR_FACTORY_PROOF_HOME, else HOME/.har/factory-proof, else nowhere', () => {
    expect(getFactoryProofHome({ HAR_FACTORY_PROOF_HOME: '/x/fp', HOME: '/h' })).toBe(path.resolve('/x/fp'));
    expect(getFactoryProofHome({ HOME: '/h' })).toBe(path.join('/h', '.har', 'factory-proof'));
    expect(getFactoryProofHome({ PATH: '/nonexistent' })).toBeNull();
    expect(managedFactoryProofBin({ PATH: '/nonexistent' })).toBeNull();
  });

  it('reinstalls when the installed version is not the pin, or an override changed', () => {
    expect(
      factoryProofNeedsInstall({
        HAR_FACTORY_PROOF_HOME: managedPrefix('0.4.0'),
      }),
    ).toBe(false);
    expect(
      factoryProofNeedsInstall({
        HAR_FACTORY_PROOF_HOME: managedPrefix('0.2.0'),
      }),
    ).toBe(true);
    expect(
      factoryProofNeedsInstall({
        HAR_FACTORY_PROOF_HOME: tmp('har-fp-empty-'),
      }),
    ).toBe(true);
    const overridden = managedPrefix('0.4.0', '/tmp/factory-proof.tgz');
    expect(
      factoryProofNeedsInstall({
        HAR_FACTORY_PROOF_HOME: overridden,
        HAR_FACTORY_PROOF_PACKAGE: '/tmp/factory-proof.tgz',
      }),
    ).toBe(false);
    expect(factoryProofNeedsInstall({ HAR_FACTORY_PROOF_HOME: overridden })).toBe(true);
  });

  it('resolves HAR_FACTORY_PROOF_BIN, then the managed copy, then PATH', () => {
    const home = managedPrefix('0.4.0');
    const managed = path.join(home, 'node_modules', '.bin', 'git-factory');
    const binDir = tmp('har-fp-path-');
    const onPath = path.join(binDir, 'git-factory');
    fs.copyFileSync(FAKE_BIN, onPath);
    fs.chmodSync(onPath, 0o755);

    expect(resolveFactoryProofBin({ HAR_FACTORY_PROOF_HOME: home, PATH: binDir })).toBe(managed);
    expect(
      resolveFactoryProofBin({
        HAR_FACTORY_PROOF_HOME: home,
        HAR_FACTORY_PROOF_BIN: onPath,
        PATH: binDir,
      }),
    ).toBe(path.resolve(onPath));
    expect(
      resolveFactoryProofBin({
        HAR_FACTORY_PROOF_HOME: tmp('har-fp-empty-'),
        PATH: binDir,
      }),
    ).toBe(onPath);
  });

  describe('ensureFactoryProof', () => {
    it('installs nothing when proofs are off, or under the default with no git-factory anywhere', () => {
      const home = tmp('har-fp-home-');
      expect(
        ensureFactoryProof(repo('HAR_FACTORY_PROOF=off\n'), {
          HAR_FACTORY_PROOF_HOME: home,
        }),
      ).toEqual({
        status: 'skipped',
        reason: 'off',
      });
      expect(
        ensureFactoryProof(repo(), {
          HAR_FACTORY_PROOF_HOME: home,
          PATH: '/nonexistent',
        }),
      ).toEqual({
        status: 'skipped',
        reason: 'not-opted-in',
      });
      expect(fs.readdirSync(home)).toEqual([]);
    });

    it('leaves an explicit HAR_FACTORY_PROOF_BIN alone', () => {
      expect(
        ensureFactoryProof(repo('HAR_FACTORY_PROOF=notes\n'), {
          HAR_FACTORY_PROOF_HOME: tmp('har-fp-home-'),
          HAR_FACTORY_PROOF_BIN: FAKE_BIN,
        }),
      ).toEqual({ status: 'skipped', reason: 'explicit-bin', version: '0.2.0' });
    });

    it('keeps a current install', () => {
      const home = managedPrefix('0.4.0');
      const result = ensureFactoryProof(repo('HAR_FACTORY_PROOF=notes+trailers\n'), { HAR_FACTORY_PROOF_HOME: home });
      expect(result).toEqual({
        status: 'current',
        bin: path.join(home, 'node_modules', '.bin', 'git-factory'),
        version: '0.4.0',
      });
      expect(describeEnsureFactoryProof(result)).toBe('git factory: 0.4.0 (current)');
    });

    it('installs when the repository opts in, then uses that copy', () => {
      const home = path.join(tmp('har-fp-home-'), 'factory-proof');
      const env = {
        ...process.env,
        HAR_FACTORY_PROOF_HOME: home,
        HAR_FACTORY_PROOF_PACKAGE: localFactoryProofPackage(),
        PATH: process.env.PATH,
      };
      const result = ensureFactoryProof(repo('HAR_FACTORY_PROOF=notes\n'), env);
      const bin = path.join(home, 'node_modules', '.bin', 'git-factory');
      expect(result).toEqual({ status: 'installed', bin, change: 'installed', version: '0.4.0', previousVersion: null });
      expect(describeEnsureFactoryProof(result)).toBe('git factory: 0.4.0 (installed)');
      expect(
        resolveFactoryProofBin({
          HAR_FACTORY_PROOF_HOME: home,
          PATH: '/nonexistent',
        }),
      ).toBe(bin);
      expect(ensureFactoryProof(repo('HAR_FACTORY_PROOF=notes\n'), env)).toEqual({
        status: 'current',
        bin,
        version: '0.4.0',
      });
    }, 120_000);

    it('never installs, upgrades or runs a git-factory unless the repository opts in (#643)', () => {
      const binDir = tmp('har-fp-path-');
      const log = path.join(tmp('har-fp-log-'), 'calls.jsonl');
      fs.copyFileSync(FAKE_BIN, path.join(binDir, 'git-factory'));
      fs.chmodSync(path.join(binDir, 'git-factory'), 0o755);
      // An outdated managed copy and one on PATH: neither turns proofs on.
      const home = managedPrefix('0.2.0');
      const before = fs.readFileSync(path.join(home, 'node_modules', '@osfactory', 'factory-proof', 'package.json'), 'utf8');
      for (const harnessEnv of [undefined, 'HAR_FACTORY_PROOF=\n', 'HAR_FACTORY_PROOF=off\n']) {
        const result = ensureFactoryProof(repo(harnessEnv), {
          HAR_FACTORY_PROOF_HOME: home,
          HAR_FACTORY_PROOF_PACKAGE: localFactoryProofPackage(),
          PATH: binDir,
          FAKE_GIT_FACTORY_LOG: log,
        });
        expect(result.status).toBe('skipped');
        expect(describeEnsureFactoryProof(result)).toMatch(/^git factory: skipped \(/);
      }
      expect(fs.readFileSync(path.join(home, 'node_modules', '@osfactory', 'factory-proof', 'package.json'), 'utf8')).toBe(before);
      expect(fs.existsSync(log)).toBe(false);
    });

    it('reports a failed install instead of throwing', () => {
      const result = ensureFactoryProof(repo('HAR_FACTORY_PROOF=notes\n'), {
        ...process.env,
        HAR_FACTORY_PROOF_HOME: path.join(tmp('har-fp-home-'), 'fp'),
        HAR_FACTORY_PROOF_PACKAGE: path.join(tmp('har-fp-missing-'), 'no-such-package'),
      });
      expect(result.status).toBe('failed');
      expect(describeEnsureFactoryProof(result)).toMatch(
        /^git factory: could not install @osfactory\/factory-proof@0\.4\.0: /,
      );
    }, 120_000);
  });
});
