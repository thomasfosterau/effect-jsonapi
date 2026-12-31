---
"@thomasfosterau/effect-jsonapi": minor
---

`Assemble.resource` takes `included`, the members the caller already resolved, as `Assemble.collection` does. They join the include walk's members in the document and its type: links stringified, fieldsets projected, capabilities stamped unless `capabilitiesOnIncluded` is `false`, and duplicates dropped.

`Assemble.resource` has a new last type parameter, which matters only where you write its type arguments out.
