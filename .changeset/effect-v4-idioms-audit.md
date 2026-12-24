---
"@thomasfosterau/effect-jsonapi": patch
---

Internal Effect v4 idiom adoptions with no wire-format or public API change: single-key `WeakMap` caches now use `Function.memoize`, and the unhandled-defect log in `ServerErrors.respond` uses `Effect.annotateLogs` instead of a text prefix.
