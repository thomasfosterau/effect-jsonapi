---
"@thomasfosterau/effect-jsonapi": patch
---

`Resource` builds its definitions without unchecked type assertions: `make`, `extend`, `filterable`, `clientIdPayload` and the attribute accessors are overloads over erased implementations, and the attribute descriptors are read through runtime guards. The public signatures are unchanged.
