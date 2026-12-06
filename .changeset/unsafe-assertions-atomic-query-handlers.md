---
"@thomasfosterau/effect-jsonapi": patch
---

`Atomic`, `Query` and `Handlers` build their schemas and values without unchecked type assertions: the constructors are overloads over erased implementations, and runtime values are read through guards. Two checks are new: a `Handlers` `onResource` transform that returns a value without a string `type` and `id` now throws a descriptive error rather than producing a malformed document, and encoding a query whose `filter` is not a filter tree now fails with a schema issue.
