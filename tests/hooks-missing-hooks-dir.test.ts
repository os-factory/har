import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execSync } from "child_process";
import yargs from "yargs";
import {
  getHooksStatus,
  hooksDirMissing,
  installHooks,
  missingHooksDirWarning,
  packageInstallCommand,
} from "../src/core/hooks";
import { hooksCommand } from "../src/cli/commands/hooks";

function sh(cwd: string, command: string): string {
  return execSync(command, {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

/** A husky v9 repository (core.hooksPath = .husky/_) whose package install never ran: no `.husky/_`. */
function huskyRepo(): string {
  const dir = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), "har-hooks-husky-"),
  );
  dirs.push(dir);
  sh(dir, "git init -q -b main");
  sh(dir, "git config user.email har@test.local");
  sh(dir, "git config user.name har");
  fs.mkdirSync(path.join(dir, ".har"));
  fs.writeFileSync(
    path.join(dir, ".har", "stages.json"),
    JSON.stringify({ version: "1", stages: [] }),
  );
  fs.mkdirSync(path.join(dir, ".husky"));
  fs.writeFileSync(path.join(dir, "package-lock.json"), "{}\n");
  sh(dir, "git config core.hooksPath .husky/_");
  return dir;
}

/** What `har hooks <args>` writes to stderr, without colors. */
async function runHooks(args: string[]): Promise<string> {
  const lines: string[] = [];
  const spy = jest
    .spyOn(console, "error")
    .mockImplementation((...parts: unknown[]) => {
      lines.push(parts.map(String).join(" "));
    });
  try {
    await yargs(["hooks", ...args])
      .command(hooksCommand)
      .parseAsync();
  } finally {
    spy.mockRestore();
  }
  // eslint-disable-next-line no-control-regex
  return lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
}

describe("core.hooksPath pointing at a directory that does not exist", () => {
  it("status reports the husky hooks as inactive until the package install creates .husky/_", () => {
    const dir = huskyRepo();
    installHooks({ repoPath: dir, managed: true, harInvocation: "har" });

    const missing = getHooksStatus(dir);
    expect(missing).toMatchObject({
      wiring: "managed",
      hooksDirMissing: true,
      preCommitInstalled: true,
      postCommitInstalled: true,
    });

    // What husky's `prepare` does: create the shims dir. Then git runs the hooks.
    fs.mkdirSync(path.join(dir, ".husky", "_"));
    expect(getHooksStatus(dir)).toMatchObject({
      wiring: "managed",
      hooksDirMissing: false,
    });
  });

  it("install --managed says the hooks dir is missing; --force creates the dir it writes into", () => {
    const dir = huskyRepo();
    expect(
      installHooks({ repoPath: dir, managed: true, harInvocation: "har" })
        .hooksDirMissing,
    ).toBe(true);
    expect(installHooks({ repoPath: dir, harInvocation: "har" })).toMatchObject(
      {
        wiring: "manual",
        hooksDirMissing: true,
      },
    );
    expect(
      installHooks({ repoPath: dir, force: true, harInvocation: "har" }),
    ).toMatchObject({
      wiring: "hooks-dir",
      hooksDirMissing: false,
    });
  });

  it("is not missing without core.hooksPath (git falls back to .git/hooks)", () => {
    expect(hooksDirMissing(undefined, "/nonexistent/hooks")).toBe(false);
    expect(hooksDirMissing(".husky/_", "/nonexistent/hooks")).toBe(true);
  });

  it("names the package install for the lockfile in the fix", () => {
    const dir = huskyRepo();
    expect(packageInstallCommand(dir)).toBe("npm ci");
    fs.rmSync(path.join(dir, "package-lock.json"));
    fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "");
    expect(packageInstallCommand(dir)).toBe("pnpm install");
    fs.rmSync(path.join(dir, "pnpm-lock.yaml"));
    expect(packageInstallCommand(dir)).toBe("npm install");

    const husky = missingHooksDirWarning({
      checkout: dir,
      configuredHooksPath: ".husky/_",
      huskyDir: path.join(dir, ".husky"),
    });
    expect(husky).toMatch(/git runs NO hooks here/);
    expect(husky).toContain("run the package install (`npm install`)");
    expect(
      missingHooksDirWarning({
        checkout: dir,
        configuredHooksPath: ".githooks",
      }),
    ).toContain("point core.hooksPath at a directory that exists");
  });

  it("`har hooks status` prints INACTIVE and the fix; `har hooks install --managed` warns the same", async () => {
    const dir = huskyRepo();
    const install = await runHooks(["install", "--managed", "--repo", dir]);
    expect(install).toContain(
      'core.hooksPath is ".husky/_", which does not exist',
    );
    expect(install).toContain("`npm ci`");

    const status = await runHooks(["status", "--repo", dir]);
    expect(status).toContain(
      'core.hooksPath is ".husky/_", which does not exist',
    );
    expect(status).toContain("`npm ci`");
    expect(status).toMatch(
      /pre-commit: +INACTIVE \(\.husky\/pre-commit; \.husky\/_ does not exist\)/,
    );
    expect(status).toMatch(/post-commit: +INACTIVE/);
    expect(status).not.toMatch(/pre-commit: +installed/);

    fs.mkdirSync(path.join(dir, ".husky", "_"));
    const fixed = await runHooks(["status", "--repo", dir]);
    expect(fixed).not.toContain("does not exist");
    expect(fixed).toMatch(/pre-commit: +installed \(\.husky\/pre-commit\)/);
  });
  it("never claims the gate is active while the hooks dir is missing, and says so once it exists", async () => {
    const dir = huskyRepo();
    const blocked = "Commits of unverified change batches will be blocked";
    for (const args of [["install", "--managed"], ["install"]]) {
      const install = await runHooks([...args, "--repo", dir]);
      expect(install).not.toContain(blocked);
      // The fix is given once, by the warning; the gate line only says it is inactive.
      expect(install.split("`npm ci`").length - 1).toBe(1);
    }
    const managed = await runHooks(["install", "--managed", "--repo", dir]);
    expect(managed).toContain("The commit gate stays inactive in this checkout until .husky/_ exists.");

    const status = await runHooks(["status", "--repo", dir]);
    expect(status).toMatch(/Effective: +inactive in this checkout \(would be \w+ once \.husky\/_ exists\)/);

    fs.mkdirSync(path.join(dir, ".husky", "_"));
    const fixed = await runHooks(["install", "--managed", "--repo", dir]);
    expect(fixed).toContain(blocked);
    expect(fixed).not.toContain("stays inactive");
    expect(await runHooks(["status", "--repo", dir])).toMatch(/Effective: +(block|warn|off) \(in this checkout\)/);
  });
});
