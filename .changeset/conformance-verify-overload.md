---
"@thomasfosterau/effect-jsonapi": patch
---

`Conformance.verify` also accepts an API typed as `HttpApi.Top`, and a conformance probe with a method that isn't an HTTP method fails with a `RangeError` naming it.
