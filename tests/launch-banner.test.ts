import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  describeManagedToolVersion,
  installIntoPrefix,
  pinPrefixDependency,
  prefixInstallChange,
  prefixInstallerCandidates,
} from "../src/core/prefix-package";
import { describeEnsureFactoryProof } from "../src/core/proof";
import { describeOtelHookVersion } from "../src/core/otel-hooks";
import { servedAppPorts, workDirHeading } from "../src/runtime/launch";

const dirs: string[] = [];
function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

/** A local package npm installs offline, with a `demo-tool` bin. */
function localPackage(version: string): string {
  const dir = tmp("har-banner-pkg-");
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "@har-test/demo-tool",
      version,
      bin: { "demo-tool": "cli.js" },
    }),
  );
  fs.writeFileSync(path.join(dir, "cli.js"), "#!/usr/bin/env node\n");
  fs.chmodSync(path.join(dir, "cli.js"), 0o755);
  return dir;
}

describe("managed tool versions in the launch banner", () => {
  it("pins the exact version with every prefix installer", () => {
    const [npm, bun, pnpm] = prefixInstallerCandidates(
      "/h",
      "@osfactory/otel-hook@0.15.0",
    );
    expect(npm.command).toBe("npm");
    expect(npm.args).toContain("--save-exact");
    expect(bun.command).toBe("bun");
    expect(bun.args).toContain("--exact");
    expect(pnpm.command).toBe("pnpm");
    expect(pnpm.args).toContain("--save-exact");
    for (const candidate of [npm, bun, pnpm]) {
      expect(candidate.args[candidate.args.length - 1]).toBe(
        "@osfactory/otel-hook@0.15.0",
      );
    }
  });

  it("pins a range an earlier install left in the prefix package.json", () => {
    const home = tmp("har-banner-prefix-");
    const pkgDir = path.join(home, "node_modules", "@osfactory", "otel-hook");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ version: "0.14.2" }),
    );
    const write = (dep: string) =>
      fs.writeFileSync(
        path.join(home, "package.json"),
        JSON.stringify({
          dependencies: { "@osfactory/otel-hook": dep, other: "^1.0.0" },
        }),
      );
    const read = () =>
      JSON.parse(fs.readFileSync(path.join(home, "package.json"), "utf8"))
        .dependencies;

    write("^0.14.2");
    pinPrefixDependency(home, "@osfactory/otel-hook");
    expect(read()).toEqual({
      "@osfactory/otel-hook": "0.14.2",
      other: "^1.0.0",
    });

    // A range for another version, or a path, is not HAR's pin: leave it.
    write("^0.14.1");
    pinPrefixDependency(home, "@osfactory/otel-hook");
    expect(read()["@osfactory/otel-hook"]).toBe("^0.14.1");
    write("file:/tmp/otel-hook.tgz");
    pinPrefixDependency(home, "@osfactory/otel-hook");
    expect(read()["@osfactory/otel-hook"]).toBe("file:/tmp/otel-hook.tgz");

    // No prefix at all: nothing to do, and no throw.
    expect(() =>
      pinPrefixDependency(tmp("har-banner-empty-"), "@osfactory/otel-hook"),
    ).not.toThrow();
  });

  it("reports the version before and after an install", () => {
    const home = path.join(tmp("har-banner-home-"), "prefix");
    const first = installIntoPrefix(
      home,
      localPackage("0.1.0"),
      "demo-tool",
      "@har-test/demo-tool",
    );
    expect(first).toMatchObject({
      ok: true,
      previousVersion: null,
      version: "0.1.0",
    });
    expect(prefixInstallChange(first.previousVersion, first.version)).toBe(
      "installed",
    );

    const second = installIntoPrefix(
      home,
      localPackage("0.2.0"),
      "demo-tool",
      "@har-test/demo-tool",
    );
    expect(second).toMatchObject({
      ok: true,
      previousVersion: "0.1.0",
      version: "0.2.0",
    });
    expect(prefixInstallChange(second.previousVersion, second.version)).toBe(
      "upgraded",
    );
    expect(prefixInstallChange("0.2.0", "0.2.0")).toBe("reinstalled");
  }, 120_000);

  it("keeps the previous version when an install fails", () => {
    const home = tmp("har-banner-home-");
    const pkgDir = path.join(home, "node_modules", "@har-test", "demo-tool");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ version: "0.1.0" }),
    );
    const result = installIntoPrefix(
      home,
      path.join(tmp("har-banner-missing-"), "no-such-package"),
      "demo-tool",
      "@har-test/demo-tool",
    );
    expect(result).toMatchObject({
      ok: false,
      previousVersion: "0.1.0",
      version: null,
    });
  }, 120_000);

  it("prints one otel-hook line: current, installed, or upgraded from the old version", () => {
    expect(
      describeOtelHookVersion({
        install: { change: "current", version: "0.15.0" },
      }),
    ).toBe("otel-hook: 0.15.0 (current)");
    expect(
      describeOtelHookVersion({
        install: {
          change: "installed",
          version: "0.15.0",
          previousVersion: null,
        },
      }),
    ).toBe("otel-hook: 0.15.0 (installed)");
    expect(
      describeOtelHookVersion({
        install: {
          change: "upgraded",
          version: "0.15.0",
          previousVersion: "0.14.2",
        },
      }),
    ).toBe("otel-hook: 0.15.0 (upgraded from 0.14.2)");
    expect(describeOtelHookVersion({})).toBeNull();
    expect(
      describeManagedToolVersion("otel-hook", {
        change: "current",
        version: null,
      }),
    ).toBe("otel-hook: unknown version (current)");
  });

  it("prints one git factory line whatever happened, including skipped and why", () => {
    expect(
      describeEnsureFactoryProof({
        status: "current",
        bin: "/b",
        version: "0.4.0",
      }),
    ).toBe("git factory: 0.4.0 (current)");
    expect(
      describeEnsureFactoryProof({
        status: "installed",
        bin: "/b",
        change: "installed",
        version: "0.4.0",
        previousVersion: null,
      }),
    ).toBe("git factory: 0.4.0 (installed)");
    expect(
      describeEnsureFactoryProof({
        status: "installed",
        bin: "/b",
        change: "upgraded",
        version: "0.4.0",
        previousVersion: "0.3.0",
      }),
    ).toBe("git factory: 0.4.0 (upgraded from 0.3.0)");
    expect(
      describeEnsureFactoryProof({ status: "skipped", reason: "off" }),
    ).toBe("git factory: not installed (skipped: HAR_FACTORY_PROOF=off)");
    expect(
      describeEnsureFactoryProof({
        status: "skipped",
        reason: "explicit-bin",
        version: "0.3.0",
      }),
    ).toBe("git factory: 0.3.0 (skipped: HAR_FACTORY_PROOF_BIN is set)");
    expect(
      describeEnsureFactoryProof({ status: "skipped", reason: "not-opted-in" }),
    ).toMatch(
      /^git factory: not installed \(skipped: proofs not enabled; set HAR_FACTORY_PROOF/,
    );
    expect(
      describeEnsureFactoryProof({ status: "failed", detail: "boom" }),
    ).toBe(
      "git factory: could not install @osfactory/factory-proof@0.4.0: boom",
    );
  });
});

describe("launch summary", () => {
  it("tells a worktree slot to stay out of the main checkout, and an in-place slot that it is in it", () => {
    expect(workDirHeading({ useWorktree: true, mode: "worktree" })).toBe(
      "WORK DIR (make ALL file edits under this path — never the main checkout):",
    );
    const inPlace = workDirHeading({ useWorktree: false, mode: "root" });
    expect(inPlace).toBe("Work dir (main checkout, no worktree):");
    expect(inPlace).not.toContain("never the main checkout");
    const external = workDirHeading({ useWorktree: false, mode: "external" });
    expect(external).toContain("not created by HAR");
    expect(external).not.toContain("never the main checkout");
  });

  function template(content: string): string {
    const file = path.join(
      tmp("har-banner-eco-"),
      "ecosystem.agent.template.cjs",
    );
    fs.writeFileSync(file, content);
    return file;
  }

  it("prints only the API URL for the bundled single-process template", () => {
    const bundled = path.join(
      __dirname,
      "..",
      "src",
      "templates",
      "runtime-bundles",
      "pm2-runtime",
      "ecosystem.agent.template.cjs",
    );
    expect(servedAppPorts(bundled)).toEqual({ frontend: false, api: true });
  });

  it("prints the frontend URL when the template uses the frontend port", () => {
    expect(servedAppPorts(template("env: { PORT: '${FE_PORT}' }"))).toEqual({
      frontend: true,
      api: false,
    });
    expect(
      servedAppPorts(template("PORT: env.FE_PORT }, { PORT: env.API_PORT")),
    ).toEqual({
      frontend: true,
      api: true,
    });
  });

  it("keeps both URLs when it cannot tell", () => {
    expect(servedAppPorts(template("env: { PORT: '3000' }"))).toEqual({
      frontend: true,
      api: true,
    });
    expect(
      servedAppPorts(path.join(tmp("har-banner-eco-"), "missing.cjs")),
    ).toEqual({
      frontend: true,
      api: true,
    });
  });
});
