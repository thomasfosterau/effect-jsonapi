---
"@thomasfosterau/effect-jsonapi": patch
---

`Middleware.SchemaErrors` now catches request-decoding and response-encoding failures through `HttpApiMiddleware.layerSchemaErrorTransform`, Effect's schema-error seam. Its responses are unchanged.
