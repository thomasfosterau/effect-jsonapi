---
"@thomasfosterau/effect-jsonapi": minor
---

`ResourceService.operationsLayer`'s `transaction` option now infers the added error and requirement from the function itself (issue #816): a generic transaction like `Transaction.atomically` (`<A, E, R>(effect: Effect<A, E, R>) => Effect<A, E | TE, R | TR>`) is accepted without naming the layer's `TE`/`TR` type arguments. Migration: none — the option's runtime shape is unchanged; call sites that explicitly named `TE`/`TR` still compile.
