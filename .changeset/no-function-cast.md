---
"@thomasfosterau/effect-jsonapi": patch
---

`Group.operations` and `Pagination.make` are overloads over erased implementations, and the `Client` constructors return the `HttpApiClient` client directly; no public type changes.
