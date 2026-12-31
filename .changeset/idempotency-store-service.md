---
"@thomasfosterau/effect-jsonapi": minor
---

**Breaking:** `Idempotency.Store` is a service, and `Idempotency.layer` reads it instead of taking the store as its first argument.

- `Idempotency.layer(store, options)` becomes `Idempotency.layer(options)` with `Layer.provide(Layer.succeed(Idempotency.Store, store))`.
- The type of a store is `Idempotency.Store["Service"]`.
- `Idempotency.memoryStore()` is replaced by `Idempotency.layerMemory()`, or `Idempotency.makeMemory()` for the store itself. It now forgets a recorded response after `retention`, 24 hours by default; before, it kept every record for as long as the process ran.
