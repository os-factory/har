import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import yargs from "yargs";
import { getSlotRegistryPath } from "../src/core/slot-registry";

// The CLI output of `har env launch`, end to end through run-service: the
// launch-banner unit tests check the functions that build each line, not that
// the line reaches the terminal (an earlier filter dropped the git factory one).

const finishCommand = jest.fn(async (_code: number) => undefined);
jest.mock("../src/cli/finish-command", () => ({
  finishCommand: (code: number) => finishCommand(code),
}));

// Stub the runtime pipeline: it only has to leave an active slot in the registry.
jest.mock("../src/runtime", () => {
  const actual = jest.requireActual("../src/runtime");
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

// No install from a test: report the managed git-factory as upgraded.
jest.mock("../src/core/proof", () => ({
  ...jest.requireActual("../src/core/proof"),
  ensureFactoryProof: jest.fn(() => ({
    status: "installed",
    bin: "/managed/git-factory",
    change: "upgraded",
    version: "0.4.0",
    previousVersion: "0.3.0",
  })),
}));

import { envCommand } from "../src/cli/commands/env";

const FIXTURE = path.join(__dirname, "fixtures/minimal-harness");

function makeTempRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "har-launch-banner-cli-"));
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
  // notes+trailers: an unbound slot gets the Work-Unit trailer notice (#581).
  fs.appendFileSync(
    path.join(repo, ".har", "harness.env"),
    "\nHAR_FACTORY_PROOF=notes+trailers\n",
  );
  return repo;
}

async function launch(repo: string): Promise<string[]> {
  const lines: string[] = [];
  const spy = jest
    .spyOn(console, "error")
    .mockImplementation((...parts: unknown[]) => {
      lines.push(parts.map(String).join(" "));
    });
  // The launch only sets up managed tools outside tests; keep telemetry off.
  const saved = {
    NODE_ENV: process.env.NODE_ENV,
    HAR_TELEMETRY: process.env.HAR_TELEMETRY,
  };
  process.env.NODE_ENV = "cli-test";
  process.env.HAR_TELEMETRY = "off";
  try {
    await yargs(["env", "launch", "1", "--repo", repo])
      .command(envCommand)
      .parseAsync();
  } finally {
    process.env.NODE_ENV = saved.NODE_ENV;
    if (saved.HAR_TELEMETRY === undefined) delete process.env.HAR_TELEMETRY;
    else process.env.HAR_TELEMETRY = saved.HAR_TELEMETRY;
    spy.mockRestore();
  }
  // eslint-disable-next-line no-control-regex
  return lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
}

describe("har env launch banner", () => {
  it("prints the git factory line and the unbound-slot Work-Unit line, each once", async () => {
    const repo = makeTempRepo();
    const output = await launch(repo);
    expect(finishCommand).toHaveBeenCalledWith(0);

    const factory = output.filter((line) =>
      line.includes("git factory: 0.4.0 (upgraded from 0.3.0)"),
    );
    expect(factory).toHaveLength(1);
    const unbound = output.filter((line) =>
      line.includes(
        "slot 1 has no work unit, so its commits will carry no Work-Unit trailer",
      ),
    );
    expect(unbound).toHaveLength(1);
    expect(output.some((line) => line.includes("Session ready"))).toBe(true);
  }, 30_000);
});
