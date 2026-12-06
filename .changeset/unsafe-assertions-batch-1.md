---
"@thomasfosterau/effect-jsonapi": minor
---

`Filter.LiteralCodecs` now types each field's `literal` as `Schema.Codec<unknown, string>`, which is what `Resource.filterable` returns and what the filter engine encodes through. `Client.related`'s linkage walk now skips a linkage member that isn't a `{ type, id }` object, where it used to pass it on. `ApiError.toDocument`, `Client.stripUndefined` / `related` / `walk`, `Filter.normalise`, `FlatQuery.listInput` and `ResourceService.includeTarget` are otherwise unchanged; they are now typed by overloads over erased implementations rather than assertions.
