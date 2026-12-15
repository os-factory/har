# verify

The checks `har env verify` runs. This repository has this line instead of a
`verificationStages` list in `.har/stages.json`.

- `quick`: what `har env verify <id>` runs.
- `full`: everything in `quick` plus the rest. `har env verify <id> --full`
  runs it, then every other required line.

The pipeline is required up to `full`, so the commit gate refuses a change until
it has passed on exactly that change.

The stages themselves (commands, scripts) are defined in `.har/stages.json`.
`line.json` lists which ones run and from which station:
`gate.stages[].fromStation`. To add a check, register the stage in
`.har/stages.json`, then add `{ "id": "<stage>", "fromStation": "full" }`
to `gate.stages`. `har env add-plugin` does that for you.
