## Verification contract

Every stage runs against the worktree alone — no app process, database or container. Adapt the stock commands to the repository during scaffold / `har env maintain`.

| Mode | Command | Typical steps |
|------|---------|---------------|
| Quick | `har env verify <id>` | Static checks: typecheck / compile, lint, security scanners |
| Full | `har env verify <id> --full` | Quick, plus fast unit tests |

The stock commands are generic conventions keyed by `HARNESS_ECOSYSTEM`. Replace
them with the repository's real commands; do not leave Node/npm, Python, Go,
Rust, Java, or Ruby defaults in place when they do not match the project.

Keep the plan static. Unit tests that need a running service, and integration or
browser tests, do not belong here — they need the default profile.

Use `har env launch 1 --no-worktree` only when working in the repo root.
