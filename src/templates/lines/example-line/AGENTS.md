# Authoring guide for coding agents

This repository is a **HAR verification pipeline bundle**. Read this before changing it.

## Is this a pipeline or a verification plugin?

Ask one question: **should this run on every `har env verify --full`?**

| Answer | Bundle kind | Template | Install |
|---|---|---|---|
| Yes — it must gate every change | Verification plugin | [har-plugin](https://github.com/os-factory/har-plugin) | `har env add-plugin <spec>` |
| No — it gates a *station* of a program | Verification pipeline | this repo | `har pipeline add <spec>` |

Typical pipelines: a migration executed in waves, an onboarding program, a
heavy proof jig (Docker lab, fixture end-to-end, device farm) that must exist
and be runnable but must not be on the hot path of every verify.

If you find yourself wanting to add a pipeline stage to `verificationStages` or to
the `verify` pipeline's gate, stop:
you wanted a plugin.

## Hard rules

- `line.manifest.json` declares `"kind": "line"` and **must not** declare
  `verificationStages`. The schema rejects it.
- `gate.cumulative` is `true`. A stage tagged `fromStation: X` is required at X
  **and every later station**. Adding a station may never drop an earlier
  station's stages.
- `handoff.autonomousShip` is `false`. Agents hand off; humans merge and
  release.
- `skills[]` and `mcp[]` are **declarations with install hints**. HAR does not
  vendor skill packs or MCP servers, and a pipeline never introduces a core tool
  named after a tracker or a framework.
- Station names, tracker ids, branch strategy, and fixture repos are *instance
  data*. They belong in `line.json`, never in the tooling.

## Validate

```bash
node scripts/check-manifest.mjs
```

Then prove the invariant on a scratch harness:

```bash
har pipeline add ./           # from a repo with a .har/ harness
har pipeline describe <id>
git diff -- .har/stages.json   # verificationStages must be untouched
```
