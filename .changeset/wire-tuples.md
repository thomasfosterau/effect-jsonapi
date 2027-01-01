---
"@thomasfosterau/effect-jsonapi": patch
---

`Document.Wire` keeps tuples: a `NonEmptyReadonlyArray` attribute is still non-empty in the wire type, where it used to widen to a plain `ReadonlyArray`.
