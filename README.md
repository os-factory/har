<p align="center">
  <img src="assets/logo.png" alt="HAR logo" width="120">
</p>

# HAR: The open verification harness for agentic engineering

[![Release](https://img.shields.io/github/v/release/os-factory/har)](https://github.com/os-factory/har/releases)
[![CI](https://github.com/os-factory/har/actions/workflows/test.yml/badge.svg)](https://github.com/os-factory/har/actions/workflows/test.yml)
[![Documentation](https://img.shields.io/badge/docs-harproject.dev-38c976)](https://harproject.dev/)
[![GitHub stars](https://img.shields.io/github/stars/os-factory/har?style=social)](https://github.com/os-factory/har)

**[Docs](https://harproject.dev) · [Blog](https://harproject.dev/blog/) · [HAR for teams](https://kerno.io)**

> [!NOTE]
> **HAR 2.0.0 is here.** HAR now produces open standards: every full verification becomes a [Factory Commits](https://github.com/os-factory/factory-commits) proof recorded in git that any tool can check, and every agent session and verification becomes standard OpenTelemetry for the backend of your choice.
> [Read the announcement](https://harproject.dev/blog/har-2-0-0/) · [Upgrade from 1.x](https://harproject.dev/docs/guides/upgrading-to-2-0/)

HAR is the open-source **verification harness** for agentic engineering. It runs every coding agent in its own isolated, consistent **worktree**, with deterministic validation, verifiable proof, and full observability. Run one agent or a whole fleet, with the same quality and control. It wraps the tools, tests, and CI you already use, and stays yours to customize.

<table align="center">
  <tr>
    <td align="center">
      <a href="https://youtu.be/XKl4ZzWy7mQ">
        <img src="http://img.youtube.com/vi/XKl4ZzWy7mQ/maxresdefault.jpg" alt="HAR introduction demo" width="600"/>
      </a>
    </td>
  </tr>
  <tr>
    <td align="center">
    ▶ <strong>Introduction demo</strong>, click the thumbnail to watch on YouTube
    </td>
  </tr>
</table>

Works with **Claude Code** · **Cursor** · **Codex** · any MCP agent.

## What's included out of the box

- **HAR.** The core harness, available as both a CLI and an MCP server. It turns any repository into isolated worktrees with deterministic launch, verify, and teardown stages for coding agents to work in.
- **Mission Control.** HAR's open-source local dashboard. It gives you one place to keep track of every repository, worktree, run, validation, and artifact across your projects.
- **Terminal UI.** `har tui` watches every HAR project on this computer from one terminal, k9s-style: slots, runs, stage health and agent cost, and it launches, verifies, completes and tears down slots for you.
- **Plugins.** A growing ecosystem of open source plugins that further expand HAR's customizability and functionality.

Optional, installed separately: **[herdr-har-ui](https://github.com/os-factory/herdr-har-ui)**, a layout for the [herdr](https://herdr.dev) desktop app that puts your HAR projects, their slots, the agents running in them, verification health and OTel cost next to your terminals. It can start a slot with Claude Code or Codex in one click, or chat with an agent in a repo without taking a slot.

## Install

```bash
npm install -g @osfactory/har
```

## Get started

```bash
cd my-app
har onboard               # scaffold .har/ and print a prompt for your coding agent
har env launch 1          # isolated worktree + running stack for agent slot 1
har env verify 1 --full   # run the project's real checks, record what passed
```

Full walkthrough: [Quickstart](https://harproject.dev/docs/getting-started/quick-start/).

## Why HAR

Running a coding agent is easy. Trusting what it produced, without re-checking every change by hand, is the hard part, and it only gets harder as tasks grow more complex and you run more agents at once. HAR was built to close those gaps:

1. **No standard way to run or verify a repo.** That knowledge is scattered across a README, a CLAUDE.md, Cursor rules, and CI yaml today, drifting out of sync with each other and the actual codebase. HAR replaces all of that with one machine-readable contract (.har/) that Claude Code, Cursor, Codex, or any MCP agent reads the same way.

2. **Multiple agents on one repo collide.** Shared dev server, shared database, shared ports, conflicting git state. HAR gives each agent its own worktree, ports, and database per slot, so a fleet can genuinely run concurrently.

3. **Trusting an agent's change means re-verifying it yourself.** Every task runs the same deterministic verify step and leaves an evidence trail, logs, artifacts, a validated tree hash, so a reviewer can check proof of what ran instead of relying on the agent's self-report.

4. **One platform's sandbox locks you in.** If the contract lives inside a vendor's hosted dashboard, switching coding agents later means rebuilding the whole verification setup. HAR's contract is an open standard living in the repo itself, portable across whichever agent or tool you adopt.

5. **Hand-rolled scripts rot as the stack changes.** A new dependency, a new service, a new env var, and nobody updates the script until an agent's run fails for a confusing reason. `har env maintain` diffs your installed harness against current templates and flags drift before it causes a silent failure.

HAR coordinates the work around the model, so agents can focus on the code and reviewers can trust the result.

## Benchmark: every pull request leaves a proof

We replayed 35 merged pull requests with Claude Opus and the same prompt, twice: once on a repo with a HAR harness (adapted by a model that never saw the task), once on the plain repo. Neither prompt asked the agent to test.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/benchmark/pr-pipeline-dark.gif">
    <img src="assets/benchmark/pr-pipeline-light.gif" alt="35 pull requests per side. With HAR every box is green: the full verification pipeline ran on all 35, 19 resolved. With plain Claude Code 25 left some check in the transcript, 10 ran no check at all, 17 resolved." width="720">
  </picture>
</p>

| | With HAR | Plain Claude Code |
| --- | ---: | ---: |
| Ran the project's full verification pipeline | **35/35** | 0/35 |
| Shipped with no check run at all | **0** | 10/35 |
| Resolved by hidden tests | 19/35 | 17/35 |

Every HAR session that started ran the full pipeline without being told to. Resolve rates are within noise: HAR doesn't make the model smarter. It means every change comes with a record of which stages ran, whether they passed, and how long they took, so review doesn't depend on the agent's word.

[Blog post](https://harproject.dev/blog/every-pull-request-left-a-proof/) · [Paper](benchmarks/saas-har/paper/PAPER.md) · [Raw data](benchmarks/saas-har/paper/results-public.json)

## How HAR works

```mermaid
flowchart LR
    D["Discover<br/>reads the harness contract"] --> I["Isolate<br/>one slot per agent"]

    I --> A1["Agent 1<br/>own worktree, branch, ports, DB"] --> B1["Build"] --> V1["Verify"]
    I --> A2["Agent 2<br/>own worktree, branch, ports, DB"] --> B2["Build"] --> V2["Verify"]

    V1 --> H["Hand off<br/>branch + evidence"]
    V2 --> H
```

1. **Discover.** The agent asks the harness what this project looks like, including its stack, its scripts, and what checks are available.

2. **Isolate.** Every task gets its own slot. That means a fresh copy of the repo on its own branch, with its own ports and, where the project needs it, its own database. Nothing is shared with the main checkout or with any other agent's slot.

3. **Build.** The agent edits and tests its work entirely inside that isolated copy. The main checkout stays untouched the whole time.

4. **Verify.** The project's own checks, whatever they are, run through the same pipeline every time and produce a consistent result. A full verification goes further and captures the state of the entire codebase at that moment, so a pass is tied to the exact code that was checked.

5. **Hand off.** Once verification passes, the session is torn down, but the branch and the proof of what ran are kept. A reviewer gets the code plus the evidence that it was checked.

## Documentation

Everything beyond install and first commands lives at [harproject.dev](https://harproject.dev/).

- **[Core concepts](https://harproject.dev/docs/getting-started/concepts/).** Defines the terms the rest of the docs rely on, things like harness, slot, worktree, stage, run, and validation.
- **[Agent integrations](https://harproject.dev/docs/guides/agent-integrations/).** How to install HAR workflows for Cursor, Claude Code, Codex, and other MCP clients.
- **[Verification and commit gate](https://harproject.dev/docs/guides/verification/).** How HAR binds a successful check to exact code and enforces that result at commit time.
- **[Plugins](https://harproject.dev/docs/guides/plugins/).** How to install framework-specific verification bundles, like Playwright and RocketSim, that register stages in your harness.
- **[CLI reference](https://harproject.dev/docs/reference/cli/).** Every command and option the `har` executable exposes.
- **[MCP tools](https://harproject.dev/docs/reference/mcp/).** The structured tools an MCP-connected agent calls directly, for discovery, session control, verification, and evidence.
- **[Mission Control](https://harproject.dev/docs/guides/mission-control/).** How to run the local dashboard that tracks repositories, worktrees, runs, validations, and artifacts.
- **[Terminal UI](https://harproject.dev/docs/guides/terminal-ui/).** How to watch every project and run slot commands from `har tui`.
- **[Docker Sandboxes](https://harproject.dev/docs/guides/docker-sandboxes/).** How to run a coding agent with HAR inside an isolated Docker Sandbox microVM.
- **[Architecture](https://harproject.dev/docs/project/architecture/).** HAR's internal layers, contracts, and extension points, for anyone building a plugin or contributing to the core.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for local setup, the dogfood harness loop, and architecture. Coding agents working on this repo should start with [AGENTS.md](./AGENTS.md). Maintainer release process: [RELEASING.md](./RELEASING.md).

## Maintainers

HAR is maintained by [Kerno](https://kerno.io).

## License

Licensed under the [Apache License 2.0](./LICENSE).

## Security

Report vulnerabilities via [SECURITY.md](./SECURITY.md).
