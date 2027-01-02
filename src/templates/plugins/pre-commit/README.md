# pre-commit plugin

Adds a `pre-commit-hooks` stage that runs the hooks in the repo's
`.pre-commit-config.yaml` in the agent's work dir with
[pre-commit](https://pre-commit.com), the way CI runs them with
`pre-commit run --all-files`, plus the new files the agent has not committed.
It fails when a hook fails or rewrites a file, and names each failing hook with
its output.

```bash
har env add-plugin pre-commit
```

Install pre-commit with `pipx install pre-commit`, and the tools the config's
`language: system` hooks call. See `.har/stages/PRE-COMMIT.md` after install.
