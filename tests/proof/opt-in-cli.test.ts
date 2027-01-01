import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execSync } from "child_process";
import yargs from "yargs";
import { getSlotRegistryPath } from "../../src/core/slot-registry";

// #643, at the level a user sees it: CLI output through yargs, git config and
// files on disk. Proofs are on only when .har/harness.env sets
// HAR_FACTORY_PROOF=notes|notes+trailers; a git-factory found on the machine
// never turns them on and never makes HAR install one.

// Nothing here may reach the real home: os.homedir() answers a temp dir, and
// the guard at the end fails the file if a file under the real one changed.
jest.mock("os", () => {
  const actual = jest.requireActual("os");
  const fakeHome = actual.tmpdir() + "/har-optin-fake-home-" + process.pid;
  return { ...actual, homedir: () => fakeHome };
});

const REAL_HOME = os.userInfo().homedir;
const GUARDED = [
  ".har/factory-proof/package.json",
  ".har/factory-proof/node_modules/@osfactory/factory-proof/package.json",
  ".gitconfig",
  ".config/git/config",
  ".claude/settings.json",
  ".codex/hooks.json",
  ".cursor/hooks.json",
].map((rel) => path.join(REAL_HOME, rel));
function fingerprint(): Record<string, string> {
  return Object.fromEntries(
    GUARDED.map((file) => {
      try {
        const stat = fs.statSync(file);
        const hash = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
        return [file, `${stat.mtimeMs} ${hash}`];
      } catch {
        return [file, "absent"];
      }
    }),
  );
}
const realHomeBefore = fingerprint();
afterAll(() => {
  fs.rmSync(os.homedir(), { recursive: true, force: true });
  expect(fingerprint()).toEqual(realHomeBefore);
});

const finishCommand = jest.fn(async (_code: number) => undefined);
jest.mock("../../src/cli/finish-command", () => ({
  finishCommand: (code: number) => finishCommand(code),
}));

// Stub the runtime pipeline: it only has to leave an active slot in the registry.
jest.mock("../../src/runtime", () => {
  const actual = jest.requireActual("../../src/runtime");
  return {
    ...actual,
    launchSession: jest.fn(
      async (options: { repoPath: string; agentId: number }) => {
        const file = getSlotRegistryPath(options.repoPath, options.agentId);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(
          file,
          JSON.stringify({
            version: 1,
            agentId: options.agentId,
            projectName: "minimal",
            mode: "root",
            workDir: options.repoPath,
            createdAt: new Date().toISOString(),
            status: "active",
          }),
        );
        return { code: 0, workDir: options.repoPath };
      },
    ),
  };
});

import { envCommand } from "../../src/cli/commands/env";
import { hooksCommand } from "../../src/cli/commands/hooks";
import { proofCommand } from "../../src/cli/commands/proof";

const FIXTURE = path.join(__dirname, '..', "fixtures/minimal-harness");
const FAKE_BIN = path.join(
  __dirname, '..',
  "fixtures",
  "factory-commits",
  "fake-git-factory",
);

const dirs: string[] = [];
function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  dirs.push(dir);
  return dir;
}

function sh(cwd: string, command: string): string {
  return execSync(command, {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

/** A directory holding a `git-factory` on PATH: the fake one, logging its calls. */
function fakeOnPath(): string {
  const dir = tmp("har-optin-path-");
  fs.copyFileSync(FAKE_BIN, path.join(dir, "git-factory"));
  fs.chmodSync(path.join(dir, "git-factory"), 0o755);
  return dir;
}

/** A local package npm installs offline, whose git-factory is the fake one. */
function localFactoryProofPackage(): string {
  const dir = tmp("har-optin-pkg-");
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "@osfactory/factory-proof",
      version: "0.4.0",
      bin: { "git-factory": "git-factory" },
    }),
  );
  // The fake, reporting the package's version (a child process does not see
  // the test's process.env, so FAKE_GIT_FACTORY_VERSION cannot be set from here).
  fs.writeFileSync(
    path.join(dir, "git-factory"),
    `#!/bin/sh\nFAKE_GIT_FACTORY_VERSION="\${FAKE_GIT_FACTORY_VERSION:-0.4.0}" exec "${FAKE_BIN}" "$@"\n`,
  );
  fs.chmodSync(path.join(dir, "git-factory"), 0o755);
  return dir;
}

/** A git checkout of the minimal harness, with `HAR_FACTORY_PROOF` as given (unset when undefined). */
function harnessRepo(mode?: string): string {
  const repo = tmp("har-optin-repo-");
  fs.cpSync(path.join(FIXTURE, ".har"), path.join(repo, ".har"), {
    recursive: true,
  });
  for (const dir of [
    "runs",
    "slots",
    "work-units",
    "work-attempts",
    "validation-bindings",
  ]) {
    fs.rmSync(path.join(repo, ".har", dir), { recursive: true, force: true });
  }
  const envFile = path.join(repo, ".har", "harness.env");
  const base = fs
    .readFileSync(envFile, "utf8")
    .split("\n")
    .filter((line) => !/HAR_FACTORY_PROOF\b/.test(line))
    .join("\n");
  fs.writeFileSync(
    envFile,
    mode === undefined ? base : `${base}\nHAR_FACTORY_PROOF=${mode}\n`,
  );
  sh(repo, "git init -q -b main");
  sh(repo, "git config user.email har@test.local");
  sh(repo, "git config user.name har");
  fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
  sh(repo, "git add -A");
  sh(repo, "git commit -q -m init");
  return repo;
}

const ENV_KEYS = [
  "NODE_ENV",
  "HAR_TELEMETRY",
  "PATH",
  "HAR_FACTORY_PROOF_HOME",
  "HAR_FACTORY_PROOF_BIN",
  "HAR_FACTORY_PROOF_PACKAGE",
  "FAKE_GIT_FACTORY_LOG",
  "HOME",
] as const;
let saved: Partial<Record<(typeof ENV_KEYS)[number], string>>;
let home: string;
let log: string;

beforeEach(() => {
  saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  // Outside "test", launch and `hooks install` set up git-factory, as for a user.
  process.env.NODE_ENV = "cli-test";
  process.env.HAR_TELEMETRY = "off";
  // Passed on to git-factory (callFactoryProof spreads process.env).
  process.env.HOME = os.homedir();
  fs.mkdirSync(os.homedir(), { recursive: true });
  home = path.join(tmp("har-optin-home-"), "factory-proof");
  process.env.HAR_FACTORY_PROOF_HOME = home;
  process.env.HAR_FACTORY_PROOF_PACKAGE = localFactoryProofPackage();
  delete process.env.HAR_FACTORY_PROOF_BIN;
  log = path.join(tmp("har-optin-log-"), "calls.jsonl");
  process.env.FAKE_GIT_FACTORY_LOG = log;
  process.exitCode = 0;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  process.exitCode = 0;
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

interface CliRun {
  /** Every line on stderr (HAR's messages), without colours. */
  err: string[];
  out: string;
  exitCode: number;
}

async function har(args: string[], command: unknown): Promise<CliRun> {
  const err: string[] = [];
  let out = "";
  const errSpy = jest
    .spyOn(console, "error")
    .mockImplementation((...parts: unknown[]) => {
      err.push(parts.map(String).join(" "));
    });
  const outSpy = jest
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    });
  const stderrSpy = jest
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: string | Uint8Array) => {
      err.push(...String(chunk).split("\n").filter(Boolean));
      return true;
    });
  process.exitCode = 0;
  try {
    await yargs(args)
      .command(command as never)
      .parseAsync();
  } finally {
    errSpy.mockRestore();
    outSpy.mockRestore();
    stderrSpy.mockRestore();
  }
  const exitCode = Number(process.exitCode ?? 0);
  process.exitCode = 0;
  return {
    // eslint-disable-next-line no-control-regex
    err: err.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "")),
    out,
    exitCode,
  };
}

function calls(): string[][] {
  if (!fs.existsSync(log)) return [];
  return fs
    .readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line).argv);
}

const SKIPPED_LINE =
  "git factory: skipped (proofs not enabled; enable with HAR_FACTORY_PROOF=notes in .har/harness.env)";

describe("har env launch", () => {
  it("installs nothing with HAR_FACTORY_PROOF unset, even with a git-factory on PATH, and says how to enable proofs", async () => {
    process.env.PATH = `${fakeOnPath()}${path.delimiter}${process.env.PATH}`;
    const repo = harnessRepo();
    const run = await har(["env", "launch", "1", "--repo", repo], envCommand);
    expect(finishCommand).toHaveBeenLastCalledWith(0);
    expect(run.err.filter((line) => line.includes("git factory:"))).toEqual([
      expect.stringContaining(SKIPPED_LINE),
    ]);
    expect(fs.existsSync(home)).toBe(false);
    expect(calls()).toEqual([]);
  }, 60_000);

  it("installs the pinned git-factory under HAR_FACTORY_PROOF=notes", async () => {
    process.env.PATH = `${fakeOnPath()}${path.delimiter}${process.env.PATH}`;
    const repo = harnessRepo("notes");
    const run = await har(["env", "launch", "1", "--repo", repo], envCommand);
    expect(finishCommand).toHaveBeenLastCalledWith(0);
    expect(run.err.filter((line) => line.includes("git factory:"))).toEqual([
      expect.stringContaining("git factory: 0.4.0 (installed)"),
    ]);
    expect(
      fs.existsSync(path.join(home, "node_modules", ".bin", "git-factory")),
    ).toBe(true);
  }, 120_000);
});

describe("har proof sync", () => {
  function withRemote(mode?: string): { repo: string; remote: string } {
    const repo = harnessRepo(mode);
    const remote = tmp("har-optin-remote-");
    sh(remote, "git init -q --bare");
    sh(repo, `git remote add origin ${remote}`);
    sh(repo, "git push -q origin main");
    sh(
      repo,
      `git notes --ref refs/notes/factory add -m '{"attestations":[]}' HEAD`,
    );
    return { repo, remote };
  }

  it("runs HAR's managed git factory sync when proofs are on, with no git-factory on PATH", async () => {
    // The managed copy (installed from the local package) is the only git-factory there is.
    const { repo, remote } = withRemote("notes");

    const fetchOnly = await har(
      ["proof", "sync", "--no-push", "--repo", repo],
      proofCommand,
    );
    expect(fetchOnly.exitCode).toBe(0);
    expect(fetchOnly.err).toContain("==> git factory: 0.4.0 (installed)");
    expect(fetchOnly.out).toBe("synced factory notes with origin\n");
    expect(() => sh(remote, "git rev-parse refs/notes/factory")).toThrow();

    const pushed = await har(
      ["proof", "sync", "origin", "--json", "--repo", repo],
      proofCommand,
    );
    expect(pushed.exitCode).toBe(0);
    expect(JSON.parse(pushed.out)).toMatchObject({
      remote: "origin",
      pushed: true,
    });
    expect(sh(remote, "git rev-parse refs/notes/factory")).toBe(
      sh(repo, "git rev-parse refs/notes/factory"),
    );
    expect(calls()).toEqual([
      ["sync", "--no-push"],
      ["sync", "origin", "--json"],
    ]);
  }, 120_000);

  it("refuses with one line and exit 1 when proofs are off, installing and running nothing", async () => {
    process.env.PATH = `${fakeOnPath()}${path.delimiter}${process.env.PATH}`;
    for (const mode of [undefined, "off"]) {
      const { repo, remote } = withRemote(mode);
      const run = await har(["proof", "sync", "--repo", repo], proofCommand);
      expect(run.exitCode).toBe(1);
      expect(run.out).toBe("");
      expect(run.err).toEqual([
        `✗ har proof sync: proofs are not enabled in this repository (HAR_FACTORY_PROOF is ${mode === "off" ? "off" : "not set"} in .har/harness.env), so there are no factory notes to sync — enable with HAR_FACTORY_PROOF=notes in .har/harness.env`,
      ]);
      expect(() => sh(remote, "git rev-parse refs/notes/factory")).toThrow();
    }
    expect(fs.existsSync(home)).toBe(false);
    expect(calls()).toEqual([]);
  }, 60_000);

  it("says which version it needs when the git-factory is older than 0.4.0", async () => {
    process.env.HAR_FACTORY_PROOF_BIN = FAKE_BIN; // reports 0.2.0
    const { repo } = withRemote("notes");
    const run = await har(["proof", "sync", "--repo", repo], proofCommand);
    expect(run.exitCode).toBe(2);
    expect(run.err.join("\n")).toContain(
      "git factory sync needs git-factory 0.4.0 or newer (found 0.2.0",
    );
    expect(calls()).toEqual([]);
  });
});

describe("enable, then disable", () => {
  function localConfig(repo: string): string {
    return sh(repo, "git config --local --list");
  }
  function hookFiles(repo: string): Record<string, string> {
    const dir = path.join(repo, ".git", "hooks");
    return Object.fromEntries(
      fs
        .readdirSync(dir)
        .filter((name) => !name.endsWith(".sample"))
        .sort()
        .map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]),
    );
  }

  it("har hooks install with proofs unset installs nothing for proofs, even with git-factory on PATH", async () => {
    process.env.PATH = `${fakeOnPath()}${path.delimiter}${process.env.PATH}`;
    const repo = harnessRepo();
    sh(repo, "git remote add origin https://example.invalid/acme/app.git");
    const configBefore = localConfig(repo);
    const run = await har(["hooks", "install", "--repo", repo], hooksCommand);
    expect(run.exitCode).toBe(0);
    expect(run.err).toContain(`==> ${SKIPPED_LINE}`);
    expect(localConfig(repo)).toBe(configBefore);
    expect(Object.keys(hookFiles(repo))).toEqual([
      "har-post-commit",
      "har-pre-commit",
      "post-commit",
      "pre-commit",
    ]);
    expect(fs.existsSync(home)).toBe(false);
    expect(calls()).toEqual([]);

    const status = await har(["hooks", "status", "--repo", repo], hooksCommand);
    expect(status.err).toContain(
      "==> Factory proof: off (not enabled; enable with HAR_FACTORY_PROOF=notes in .har/harness.env)",
    );
    // Nothing to suggest: no git factory line, no `har hooks install` hint.
    expect(status.err.some((line) => line.includes("git factory"))).toBe(false);
    expect(status.err.some((line) => line.includes("har hooks install"))).toBe(
      false,
    );
  }, 60_000);

  it("git config and hooks return to how they were, and the notes stay", async () => {
    process.env.HAR_FACTORY_PROOF_BIN = FAKE_BIN;
    const repo = harnessRepo();
    sh(repo, "git remote add origin https://example.invalid/acme/app.git");
    expect(
      (await har(["hooks", "install", "--repo", repo], hooksCommand)).exitCode,
    ).toBe(0);
    const configBefore = localConfig(repo);
    const hooksBefore = hookFiles(repo);
    const envFile = path.join(repo, ".har", "harness.env");
    const envBefore = fs.readFileSync(envFile, "utf8");

    // Enable: notes+trailers, then install.
    fs.appendFileSync(envFile, "HAR_FACTORY_PROOF=notes+trailers\n");
    const enabled = await har(
      ["hooks", "install", "--repo", repo],
      hooksCommand,
    );
    expect(enabled.exitCode).toBe(0);
    expect(enabled.err).toContain(
      "==> git factory setup: done",
    );
    expect(sh(repo, "git config notes.rewriteRef")).toBe("refs/notes/factory");
    expect(Object.keys(hookFiles(repo))).toContain("commit-msg");
    sh(
      repo,
      `git notes --ref refs/notes/factory add -m '{"attestations":[]}' HEAD`,
    );
    const notes = sh(repo, "git rev-parse refs/notes/factory");

    // Disable.
    const disabled = await har(
      ["proof", "disable", "--repo", repo],
      proofCommand,
    );
    expect(disabled.exitCode).toBe(0);
    expect(disabled.err).toEqual([
      "✓ Factory Commits proofs disabled: HAR_FACTORY_PROOF=off in .har/harness.env (commit it)",
      "==> Removed proof setup the current mode does not use (notes in refs/notes/factory kept): " +
        "commit-msg worker .git/hooks/har-commit-msg; HAR block in .git/hooks/commit-msg; " +
        "pre-push worker .git/hooks/har-pre-push; HAR block in .git/hooks/pre-push; " +
        "git config remote.origin.fetch +refs/notes/factory:refs/notes/remotes/origin/factory; " +
        "git config notes.rewriteRef refs/notes/factory; " +
          "git config notes.rewrite.amend false",
    ]);
    expect(fs.readFileSync(envFile, "utf8")).toBe(
      `${envBefore}HAR_FACTORY_PROOF=off\n`,
    );
    expect(localConfig(repo)).toBe(configBefore);
    expect(hookFiles(repo)).toEqual(hooksBefore);
    expect(sh(repo, "git rev-parse refs/notes/factory")).toBe(notes);
    // `har hooks install` afterwards has nothing left to remove.
    const again = await har(["hooks", "install", "--repo", repo], hooksCommand);
    expect(again.err.some((line) => line.includes("Removed proof setup"))).toBe(
      false,
    );
  }, 60_000);

  it("disables proofs in the linked worktree's harness.env and leaves the main checkout clean (#734)", async () => {
    const repo = harnessRepo("notes");
    const envFile = path.join(repo, ".har", "harness.env");
    const envBefore = fs.readFileSync(envFile, "utf8");
    const wt = path.join(tmp("har-optin-wt-"), "wt");
    sh(repo, `git worktree add -q -b wt ${wt}`);
    const wtEnv = path.join(wt, ".har", "harness.env");
    expect(fs.readFileSync(wtEnv, "utf8")).toBe(envBefore);

    const disabled = await har(
      ["proof", "disable", "--repo", wt],
      proofCommand,
    );

    expect(disabled.exitCode).toBe(0);
    expect(fs.readFileSync(wtEnv, "utf8")).toBe(
      envBefore.replace("HAR_FACTORY_PROOF=notes", "HAR_FACTORY_PROOF=off"),
    );
    expect(fs.readFileSync(envFile, "utf8")).toBe(envBefore);
    expect(disabled.err[0]).toBe(
      "✓ Factory Commits proofs disabled: HAR_FACTORY_PROOF=off in .har/harness.env (commit it); " +
        `takes effect once it is in the main checkout (${envFile})`,
    );
  }, 60_000);

  it("har hooks install removes what an earlier mode left once HAR_FACTORY_PROOF is removed, and status points at it first", async () => {
    process.env.HAR_FACTORY_PROOF_BIN = FAKE_BIN;
    const repo = harnessRepo("notes+trailers");
    sh(repo, "git remote add origin https://example.invalid/acme/app.git");
    const configBefore = localConfig(repo);
    await har(["hooks", "install", "--repo", repo], hooksCommand);
    const envFile = path.join(repo, ".har", "harness.env");
    fs.writeFileSync(
      envFile,
      fs
        .readFileSync(envFile, "utf8")
        .replace("HAR_FACTORY_PROOF=notes+trailers\n", ""),
    );

    const status = await har(["hooks", "status", "--repo", repo], hooksCommand);
    expect(status.err).toContain(
      "⚠ Proof setup left from an earlier mode: commit-msg worker .git/hooks/har-commit-msg; " +
        "HAR block in .git/hooks/commit-msg; " +
        "pre-push worker .git/hooks/har-pre-push; HAR block in .git/hooks/pre-push; " +
        "git config remote.origin.fetch +refs/notes/factory:refs/notes/remotes/origin/factory; " +
        "git config notes.rewriteRef refs/notes/factory; git config notes.rewrite.amend false — `har hooks install` removes it (notes are kept)",
    );

    const run = await har(["hooks", "install", "--repo", repo], hooksCommand);
    expect(run.err).toContain(
      "==> Removed proof setup the current mode does not use (notes in refs/notes/factory kept): " +
        "commit-msg worker .git/hooks/har-commit-msg; HAR block in .git/hooks/commit-msg; " +
        "pre-push worker .git/hooks/har-pre-push; HAR block in .git/hooks/pre-push; " +
        "git config remote.origin.fetch +refs/notes/factory:refs/notes/remotes/origin/factory; " +
        "git config notes.rewriteRef refs/notes/factory; " +
          "git config notes.rewrite.amend false",
    );
    expect(localConfig(repo)).toBe(configBefore);
    expect(fs.existsSync(path.join(repo, ".git", "hooks", "commit-msg"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(repo, ".git", "hooks", "pre-push"))).toBe(false);
    expect(fs.existsSync(path.join(repo, ".git", "hooks", "har-pre-push"))).toBe(false);
  }, 60_000);
});
