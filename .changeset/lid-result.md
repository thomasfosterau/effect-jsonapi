---
"@thomasfosterau/effect-jsonapi": minor
---

**Breaking:** `Lid.make()`'s `identifier` and `resolveLinkage` return a `Result` that fails with `Lid.UnknownLidError`, instead of throwing it. In a handler, replace `Effect.try` with `yield* Effect.fromResult(lids.identifier(…))` and recover with `Effect.catchTag("UnknownLidError", …)`.

`UnknownLidError` is now a `Schema.TaggedError` that also carries the resource `type`; construct it with `new Lid.UnknownLidError({ type, lid })`.
