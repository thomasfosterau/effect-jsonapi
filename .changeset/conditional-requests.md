---
"@thomasfosterau/effect-jsonapi": minor
---

Add opt-in conditional requests: weak body and strong resource-version `ETag` validators, `If-None-Match` revalidation with 304 responses, and `If-Match` write preconditions with 412/428 errors. Includes atomic memory and SQL checks, an opt-in client revalidation cache with `Client.ifMatch`, OpenAPI declarations, conformance rules, and per-endpoint `JsonApiConfig.Override` support.
