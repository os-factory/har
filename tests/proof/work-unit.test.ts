import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";

// The ingest publisher and Mission Control are not under test here.
jest.mock("../../src/core/ingest-publish", () => ({
  ...jest.requireActual("../../src/core/ingest-publish"),
  publishFactoryRun: jest.fn(async () => ({ queued: [] })),
  publishSlotRecords: jest.fn(async () => ({ queued: [] })),
}));
jest.mock("../../src/core/control-notify", () => ({
  notifyControlSync: jest.fn(),
}));

import { scaffoldHarnessBoilerplate } from "../../src/harness/generator";
import { runVerification } from "../../src/core/run-service";
import { writeSlotRegistry } from "../../src/core/slot-registry";
import { bindWorkUnit } from "../../src/core/work-bind";
import { createWorkAttempt, upsertWorkUnit } from "../../src/core/work-units";
import {
  recordCommitAssociation,
  recordCommitTrailers,
} from "../../src/core/hooks";
import {
  describeUnboundSlotTrailers,
  factoryProofNoWorkUnitHint,
  verificationTraceId,
} from "../../src/core/proof";

// #581: a Factory Commits proof names a work unit and its attempt only when the
// slot is bound to one (`har env launch --work-id`, or `har env work-bind`). A
// bound slot's proof, note and Work-Unit trailer carry them; an unbound slot's
// full verify says, in one line, that its proof names no work unit.

const FAKE_BIN = path.join(
  __dirname, '..',
  "fixtures",
  "factory-commits",
  "fake-git-factory",
);
const ATTEMPT = "00000000-0000-4000-8000-000000000581";

// Under `har env verify` the test process itself inherits a slot surface.
const SURFACE_VARS = [
  "WORK_DIR",
  "ENV_FILE",
  "AGENT_ID",
  "HAR_AGENT_ID",
  "HAR_HARNESS_DIR",
  "HAR_DEFINITION_DIR",
  "HAR_STAGE_LOG_DIR",
  "HAR_FACTORY_PROOF_BIN",
  "FAKE_GIT_FACTORY_LOG",
  "FAKE_GIT_FACTORY_EXIT",
];
const saved: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

beforeEach(() => {
  for (const name of SURFACE_VARS) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  process.env.HAR_FACTORY_PROOF_BIN = FAKE_BIN;
});

afterEach(() => {
  for (const name of SURFACE_VARS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

function writeScript(harnessRoot: string, id: string, body: string): void {
  const file = path.join(harnessRoot, ".har", "stages", `${id}.sh`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, {
    mode: 0o755,
  });
}

/**
 * A committed main checkout with one passing verify stage, and slot 1 as a git
 * worktree of it. `workUnit` writes the slot registry the way `launch --work-id`
 * does: the unit, its attempt and the slot's `workUnitId`/`attemptId`.
 */
function makeSlot(options: {
  mode: string;
  workUnit?: { id: string; source: string };
  /** A slot launched without a work unit still has an attempt. */
  attemptOnly?: boolean;
}): {
  main: string;
  slot: string;
} {
  const base = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "har-581-")),
  );
  tempDirs.push(base);
  const main = path.join(base, "main");
  fs.mkdirSync(main);
  fs.writeFileSync(
    path.join(main, "package.json"),
    '{"name":"app","version":"1.0.0"}\n',
  );
  scaffoldHarnessBoilerplate(main, { force: true, profile: "cli" });
  writeScript(main, "probe", "echo ok");
  const stagesFile = path.join(main, ".har", "stages.json");
  const registry = JSON.parse(fs.readFileSync(stagesFile, "utf8"));
  registry.stages = registry.stages.filter(
    (stage: { kind?: string }) =>
      !["test", "custom"].includes(String(stage.kind)),
  );
  registry.stages.push({
    id: "probe",
    kind: "test",
    tier: "quick",
    script: "stages/probe.sh",
    requiresAgentId: false,
  });
  registry.verificationStages = ["probe"];
  fs.writeFileSync(stagesFile, JSON.stringify(registry, null, 2) + "\n");
  fs.appendFileSync(
    path.join(main, ".har", "harness.env"),
    `\nHAR_FACTORY_PROOF=${options.mode}\n`,
  );
  git(main, "init", "-q", "-b", "main");
  git(main, "config", "user.email", "har@test.local");
  git(main, "config", "user.name", "har");
  git(main, "config", "commit.gpgsign", "false");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "init");

  const slot = path.join(base, "slot");
  git(main, "worktree", "add", "-q", "-b", "session", slot);
  fs.writeFileSync(path.join(slot, ".env.agent.1"), "AGENT_ID=1\n");
  if (options.workUnit) {
    upsertWorkUnit(main, {
      workUnitId: options.workUnit.id,
      source: options.workUnit.source,
      title: "Secret title",
    });
    createWorkAttempt(main, {
      attemptId: ATTEMPT,
      workUnitId: options.workUnit.id,
      agentId: 1,
    });
  }
  writeSlotRegistry(main, {
    agentId: 1,
    projectName: "app",
    mode: "worktree",
    workDir: slot,
    worktreePath: slot,
    branch: "session",
    baseBranch: "main",
    baseCommit: git(main, "rev-parse", "HEAD"),
    suffix: "test",
    createdAt: new Date().toISOString(),
    notifyControl: false,
    ...(options.workUnit
      ? { workUnitId: options.workUnit.id, attemptId: ATTEMPT }
      : {}),
    ...(options.attemptOnly ? { attemptId: ATTEMPT } : {}),
  });
  return { main, slot };
}

function statementFor(slot: string, treeHash: string) {
  const entry = JSON.parse(
    fs.readFileSync(
      path.join(slot, ".har", "validations", `${treeHash}.attestation.json`),
      "utf8",
    ),
  );
  return JSON.parse(
    Buffer.from(entry.envelope.payload, "base64").toString("utf8"),
  );
}

function messageFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "har-581-msg-"));
  tempDirs.push(dir);
  const file = path.join(dir, "COMMIT_EDITMSG");
  fs.writeFileSync(file, "feat: change\n");
  return file;
}

/** Change, verify --full, then commit with the trailers and the note the hooks would add. */
async function verifyAndCommit(main: string, slot: string) {
  fs.writeFileSync(path.join(slot, "change.txt"), "changed\n");
  const result = await runVerification({
    repoPath: main,
    agentId: 1,
    full: true,
    capture: true,
  });
  git(slot, "add", "change.txt");
  const file = messageFile();
  const trailers = recordCommitTrailers(slot, file);
  git(slot, "commit", "-q", "-F", file);
  const association = await recordCommitAssociation(slot);
  const message = git(slot, "log", "-1", "--format=%B");
  const note = JSON.parse(
    git(slot, "notes", "--ref", "refs/notes/factory", "show", "HEAD"),
  );
  return { result, trailers, association, message, note };
}

describe("a bound slot: the proof, the note and the trailers carry the work unit and the attempt (#581)", () => {
  it("bound at launch (--work-id)", async () => {
    const { main, slot } = makeSlot({
      mode: "notes+trailers",
      workUnit: { id: "widget-123", source: "github" },
    });

    const { result, trailers, association, message, note } =
      await verifyAndCommit(main, slot);

    expect(result.verification?.status).toBe("pass");
    expect(result.proof?.status).toBe("attested");
    expect(result.proofHint).toBeUndefined();
    const validation = result.validation!;
    const statement = statementFor(slot, validation.treeHash);
    expect(statement.predicate.workUnit).toEqual({
      id: "widget-123",
      source: "github",
      attemptId: ATTEMPT,
    });

    expect(trailers?.status).toBe("attested");
    expect(message).toContain("Work-Unit: github:widget-123");
    expect(message).toContain(
      `Factory-Run: ${validation.validationId}; trace=${verificationTraceId(validation.validationId)}`,
    );
    expect(message).toContain(
      `Factory-Attestation: ${validation.attestationDigest}`,
    );
    expect(message).not.toContain("Secret title");

    expect(association.attached).toBe(true);
    expect(note.attestations.map((a: { digest: string }) => a.digest)).toEqual([
      validation.attestationDigest,
    ]);
    const noted = JSON.parse(
      Buffer.from(note.attestations[0].envelope.payload, "base64").toString(
        "utf8",
      ),
    );
    expect(noted.predicate.workUnit).toEqual({
      id: "widget-123",
      source: "github",
      attemptId: ATTEMPT,
    });
  });

  it("bound after launch (har env work-bind)", async () => {
    const { main, slot } = makeSlot({ mode: "notes+trailers" });
    const bound = bindWorkUnit({
      repoPath: main,
      agentId: 1,
      workUnitId: "widget-456",
      source: "github",
      env: {},
    });

    const { result, message, note } = await verifyAndCommit(main, slot);

    expect(result.proof?.status).toBe("attested");
    expect(result.proofHint).toBeUndefined();
    const statement = statementFor(slot, result.validation!.treeHash);
    expect(statement.predicate.workUnit).toEqual({
      id: "widget-456",
      source: "github",
      attemptId: bound.attemptId,
    });
    expect(message).toContain("Work-Unit: github:widget-456");
    const noted = JSON.parse(
      Buffer.from(note.attestations[0].envelope.payload, "base64").toString(
        "utf8",
      ),
    );
    expect(noted.predicate.workUnit.attemptId).toBe(bound.attemptId);
  });
});

describe("an unbound slot (#581)", () => {
  it("verify --full says in one line that the proof has no work unit; the commit has no Work-Unit trailer", async () => {
    const { main, slot } = makeSlot({ mode: "notes+trailers" });

    const { result, message } = await verifyAndCommit(main, slot);

    expect(result.proof?.status).toBe("attested");
    expect(result.proofHint).toBe(factoryProofNoWorkUnitHint(1));
    expect(result.proofHint).toContain("proof has no work unit");
    expect(result.proofHint).toContain("har env work-bind 1 --work-id <id>");
    expect(result.proofHint).not.toContain("\n");
    expect(
      statementFor(slot, result.validation!.treeHash).predicate.workUnit,
    ).toBeUndefined();
    expect(message).toContain(
      `Factory-Run: ${result.validation!.validationId}`,
    );
    expect(message).not.toContain("Work-Unit:");
  });

  it("the validation records the slot's attempt, so a backfill can send it without a work unit binding", async () => {
    const { main, slot } = makeSlot({ mode: "off", attemptOnly: true });
    fs.writeFileSync(path.join(slot, "change.txt"), "changed\n");
    const publish = jest.requireMock("../../src/core/ingest-publish")
      .publishFactoryRun as jest.Mock;
    publish.mockClear();

    const result = await runVerification({
      repoPath: main,
      agentId: 1,
      full: true,
      capture: true,
    });

    expect(result.validation?.attemptId).toBe(ATTEMPT);
    const stored = JSON.parse(
      fs.readFileSync(
        path.join(
          slot,
          ".har",
          "validations",
          `${result.validation!.treeHash}.json`,
        ),
        "utf8",
      ),
    );
    expect(stored.attemptId).toBe(ATTEMPT);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId: ATTEMPT }),
    );
  });

  it("says nothing when no proof was written (HAR_FACTORY_PROOF=off) or on a quick verify", async () => {
    const off = makeSlot({ mode: "off" });
    fs.writeFileSync(path.join(off.slot, "change.txt"), "changed\n");
    const offResult = await runVerification({
      repoPath: off.main,
      agentId: 1,
      full: true,
      capture: true,
    });
    expect(offResult.proof).toBeUndefined();
    expect(offResult.proofHint).toBeUndefined();

    const quick = makeSlot({ mode: "notes" });
    fs.writeFileSync(path.join(quick.slot, "change.txt"), "changed\n");
    const quickResult = await runVerification({
      repoPath: quick.main,
      agentId: 1,
      capture: true,
    });
    expect(quickResult.proof).toBeUndefined();
    expect(quickResult.proofHint).toBeUndefined();
  });

  it("the launch banner line: only under notes+trailers, and only for an unbound slot", () => {
    const trailers = makeSlot({ mode: "notes+trailers" });
    const line = describeUnboundSlotTrailers(trailers.main, 1, undefined);
    expect(line).toContain("no Work-Unit trailer");
    expect(line).toContain("har env work-bind 1 --work-id <id>");
    expect(line).not.toContain("\n");
    // Read from the main checkout's harness.env, also from the slot worktree.
    expect(describeUnboundSlotTrailers(trailers.slot, 1, undefined)).toBe(line);
    expect(
      describeUnboundSlotTrailers(trailers.main, 1, "widget-123"),
    ).toBeUndefined();

    const notes = makeSlot({ mode: "notes" });
    expect(
      describeUnboundSlotTrailers(notes.main, 1, undefined),
    ).toBeUndefined();
  });
});
