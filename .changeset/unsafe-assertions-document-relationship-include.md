---
"@thomasfosterau/effect-jsonapi": patch
---

`Document`, `Relationship` and `Include` build their schemas and descriptors without unchecked type assertions. The constructors are overloads over erased implementations, and the schema introspection reads its members through guards. The public signatures are unchanged.
