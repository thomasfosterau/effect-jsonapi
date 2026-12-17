---
"@thomasfosterau/effect-jsonapi": patch
---

`Middleware.SchemaErrors` now reads a response body back once for both the sparse-fieldset and full-linkage checks. It checks linkage on the projected document in memory, and copies a document only when a fieldset removes a field. The full-linkage walk keys identities without a schema run and keeps its sets in mutable hash structures, which also speeds up the builders' check. The verdicts are unchanged.
