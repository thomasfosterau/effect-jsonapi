---
"@thomasfosterau/effect-jsonapi": minor
---

Per-request field visibility and writability: `ResourceService.authorize` takes an optional `fields` policy, whose entries name an attribute or relationship (by wire name) with optional `read` and `write` predicates (`Effect<boolean, E, R>` over the viewer and the request, evaluated at most once per service call).

- A `read` predicate may only name a field whose response schema is already optional (an optional attribute, or a `whenIncluded` / `optional`-linkage relationship); naming a required one is a compile error, so hiding a field never invalidates a document and the OpenAPI document is unchanged. A `write` predicate may name any declared field.
- Reads leave a denied field out of every answer — `find`, `findMany` (so `included`), `list`, and the results of `create` and `update`; a denied relationship also empties its related and `/relationships/…` endpoints, its counts and the `include` paths through it, and the full-linkage check still passes. Asking for a hidden field in `fields[TYPE]` is not an error.
- A `filter[...]` or `sort` naming a denied field is refused 400 with `source.parameter` (`ApiError.HiddenFieldParameter`); a write carrying a field whose `write` or `read` predicate denies is refused 403 with `source.pointer` to the member (`ApiError.ForbiddenField`), before the service runs, in atomic operations with the operation's index in the pointer.
