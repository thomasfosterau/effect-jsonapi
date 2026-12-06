---
"@thomasfosterau/effect-jsonapi": minor
---

A capability hook's viewer type now comes from the `viewer` option alone, in `Assemble` and in `ResourceHandlers.readOnly`, `make` and `related`. Without a `viewer`, the hook is handed `undefined`, as it always was at runtime, and its viewer parameter must now accept that: a hook typed `(resource, viewer: Admin)` no longer compiles without a `viewer`. Give the parameter as `viewer?: Admin`, or pass a `viewer`. The viewer type parameter defaults to `undefined` throughout.
