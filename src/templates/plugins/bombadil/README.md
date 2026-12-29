# Bombadil plugin

Adds a `ui-properties` stage that runs
[Bombadil](https://github.com/antithesishq/bombadil) against the slot's running
web app. Bombadil explores it with random clicks, typing and navigation and
fails the stage when a property breaks.

```bash
har env add-plugin bombadil
```

The stage uses the repo's spec in `bombadil/spec.ts` or
`bombadil/specification.ts`, or Bombadil's built-in properties: no uncaught
exceptions, no unhandled promise rejections, no console errors and no HTTP error
responses. It runs `bombadil browser fuzz` for 60 seconds, 4 runs at a time.
See `.har/stages/BOMBADIL.md` after install.
