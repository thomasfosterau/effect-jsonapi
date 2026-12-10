---
"@thomasfosterau/effect-jsonapi": patch
---

`Endpoint.resource` (and so `Group.resource`) accepts a schema class as `meta`: it replaces the base meta, where it was called as a function of it and threw. `Endpoint.resource` is now a function declaration whose overload names its endpoints; its type is unchanged.
