---
"@thomasfosterau/effect-jsonapi": patch
---

The endpoint constructors build through a typed wrapper of effect's `HttpApiEndpoint` constructors instead of suppressing its stream guard on `error`. Endpoint types are unchanged; their emitted declarations now name the codec mappings from an internal module.
