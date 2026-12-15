# .har — Agent Harness (light profile)

This directory is the **agent harness** for this repository. It lets AI coding agents work in isolated git worktrees and verify their changes with static checks and fast unit tests. The light profile **starts nothing**: no app processes, no containers, and no Docker requirement.

Generated and maintained by [`har`](https://github.com/os-factory/har). Run `har env maintain` when the repo stack changes.

**The harness is how you run this project.** Launch a slot to work in isolation; don't hand-roll setup. If a harness command fails, fix the harness or report it — don't silently fall back to ad-hoc commands.

When agents need a running app, a database or browser tests, re-scaffold with the default profile (`har env init --force --profile default`, then adapt).
