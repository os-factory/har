# Set up the har harness in this repository

You are onboarding this repository onto har (an agent-harness orchestrator). Do every step yourself — do not ask the user to paste prompts or run commands unless a step needs their approval.

## 1. Ensure the har CLI is installed

```bash
har --version
```

If missing, install it and re-check:

```bash
npm install -g @osfactory/har
```

## 2. Check Docker

Docker is required: Mission Control runs as a container and harness infrastructure
(databases, queues, browsers) starts through Docker Compose.

```bash
docker info
```

If the command fails, tell the user Docker must be installed and running
(https://docs.docker.com/get-started/get-docker/). You can still scaffold the
harness, but say clearly that Mission Control and containerized infra stay
unavailable until Docker works.

## 3. Pick a harness profile

Inspect the repository and choose the profile that matches how agents will run it:

| Profile | Use when |
|---------|----------|
| `default` | Web app / server with a long-running process (Next.js, Rails, Django, APIs) |
| `cli` | CLI tool, library, or npm package — no dev server to keep alive |
| `ios` | iOS / Swift app built with xcodebuild + Simulator |

Tell the user which profile you picked and why before continuing.

## 4. Initialize the harness

Call `har_init_harness` with the chosen `profile` (`default`, `cli`, or `ios`).
Do not run `har onboard` (that wizard is for humans) and do not advertise
`har env init` as the first-run command.

If `.har/` already exists, stop and suggest `/har-maintain` instead.

## 5. Perform the adaptation yourself

`har_init_harness` writes an adaptation prompt to `.har/ADAPT-PROMPT.md`. Read that file and **execute its instructions yourself, now, in this session** — tailor the harness configuration surface (`harness.env`, `stages.json` + `.har/stages/`, `.har/hooks/`, `docker-compose.agent.yml`, `env.template`) and `AGENTS.md` to this repository's real stack, ports, and commands. Drive the harness with `har env …` or MCP. Project-owned files under `.har/stages/` and `.har/hooks/` are yours — do not delete them.

## 6. Register the project's checks as stages

Convert the repository's real check commands (test, lint, typecheck, whatever CI runs) into registered stages so they run in `verify --full` and are visible to every agent. Copy CI's test environment onto those stages — time zone, locale, and variables the job sets or unsets — via the stage `env` field, as `.har/ADAPT-PROMPT.md` requires. Read `.har/STAGES.md` for the contract, then:

```json
{ "id": "unit-tests", "kind": "test", "command": "npm test", "tier": "quick" }
```

(add the entry to `.har/stages.json` `stages`, and its id to the `verify` pipeline's gate in `.har/lines/verify/line.json` — `{ "id": "unit-tests", "fromStation": "quick" }` — or to `verificationStages` in a harness that still has that list).

- Use a command stage for one-liner checks; when a check needs the slot's env, ports, or artifacts, scaffold a project-owned plugin: `har plugin create <id>`, implement `.har/plugins/<id>/stages/<id>.sh`, then `har env add-plugin <id>`.
- Rich integrations ship as **plugins**: `har env add-plugin --list`, then e.g. `har env add-plugin playwright` (web) or `har env add-plugin rocketsim` (iOS). Plugins install stages; agents only talk to the stage registry.

## 7. Commit the harness before launch

A session worktree is created from HEAD. Untracked `.har/` stays in this checkout: preflight warns, and launch cannot see the scaffold. After the user confirms, commit here first:

```bash
git add .har/ AGENTS.md .claude/ .cursor/ 2>/dev/null || git add .har/ AGENTS.md
git commit -m "chore: add har agent harness"
```

Tell the user what that setup commit's proof status is. It is made before any full verify, in the main checkout:

- The commit gate's default scope is `worktrees`, so here it warns and does not block.
- No `Factory-Run`, `Factory-Attestation`, or `Work-Unit` trailers are written.
- `har proof verify` reports level `none`.

A later `har env verify --full` of this same tree can attach a note to HEAD (the "HEAD already has the verified tree" path). That note can raise the commit to L1. Trailers stay absent: they are written only at commit time, and only for a tree that is already verified.

Init applies the user's `har preferences` commit-gate policy. Confirm with
`har hooks status`. When it reports `core.hooksPath` (husky) with no HAR block,
the gate is not active: with the user's approval, run `har hooks install --managed`
and commit the `.husky/` changes it makes. Recommend `har hooks install --claude`
separately when the Claude Code main-checkout worktree guard is useful.

## 8. Prove the harness works

```bash
har env launch 1
har env verify 1
har env verify 1 --full
```

Fix failures inside the slot worktree. Harness edits made in this checkout after the setup commit are not in the worktree until they are committed and the slot is launched again. When verify passes on the unchanged setup tree, the note described above may land on that commit.

Tear down or keep the slot as the user prefers (`har env teardown 1` keeps the branch).
