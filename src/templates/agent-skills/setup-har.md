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

`har_init_harness` writes an adaptation prompt to `.har/ADAPT-PROMPT.md`. Read that file and **execute its instructions yourself, now, in this session** — tailor the harness configuration surface (`harness.env`, `stages.json` + `.har/stages/`, `.har/hooks/`, `docker-compose.agent.yml`, `env.template`) and `AGENTS.md` to this repository's real stack, ports, and commands. The `./.har/*.sh` files are generated shims over the packaged runtime — never edit them.

## 6. Register the project's checks as stages

Convert the repository's real check commands (test, lint, typecheck, whatever CI runs) into registered stages so they run in `verify --full` and are visible to every agent. Read `.har/STAGES.md` for the contract, then:

```json
{ "id": "unit-tests", "kind": "test", "command": "npm test", "tier": "quick" }
```

(add the entry to `.har/stages.json` `stages` and its id to `verificationStages`).

- Use a command stage for one-liner checks; when a check needs the slot's env, ports, or artifacts, scaffold a project-owned plugin: `har plugin create <id>`, implement `.har/plugins/<id>/stages/<id>.sh`, then `har env add-plugin <id>`.
- Rich integrations ship as **plugins**: `har env add-plugin --list`, then e.g. `har env add-plugin playwright` (web) or `har env add-plugin rocketsim` (iOS). Plugins install stages; agents only talk to the stage registry.

## 7. Prove the harness works

Finish the adaptation (including `har env maintain --finalize`) before this step,
and do not commit the harness yet. A session worktree is created from HEAD, which
has no `.har/`, so `har env launch` copies the uncommitted harness into it: `.har/`
and the other files init wrote (`AGENTS.md`, `CLAUDE.md`, skills, Cursor rule,
`.gitignore`).
The launch output lists what it copied.

```bash
har env launch 1
har env verify 1 --full
```

Fix failures in the work dir launch printed — that copy is the one you commit —
and re-run verify until it passes.

## 8. Commit

After the user confirms, commit the harness **in the session work dir**, so the
commit is exactly the tree verify covered (the commit gate and any Factory
Commits proof refer to that tree):

```bash
cd <work dir>
git add -A
git commit -m "chore: add har agent harness"
```

The main checkout keeps its uncommitted copy, and git will not merge over
untracked files. Before the session branch is merged into the main checkout (or
pulled there after its pull request merges), stash that copy in the main checkout
with the command launch printed — `git stash push --include-untracked -- .har/ AGENTS.md …`
— and drop the stash once the merge is in. Then `har env complete 1` keeps the
branch for a pull request.

Init applies the user's `har preferences` commit-gate policy. Confirm with
`har hooks status`. When it reports `core.hooksPath` (husky) with no HAR block,
the gate is not active: with the user's approval, run `har hooks install --managed`
and commit the `.husky/` changes it makes. Recommend `har hooks install --claude`
separately when the Claude Code main-checkout worktree guard is useful.
