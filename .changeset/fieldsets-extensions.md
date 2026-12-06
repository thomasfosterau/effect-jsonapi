---
"@thomasfosterau/effect-jsonapi": minor
---

Add `unknownFieldsetMembers: "reject" | "ignore"` to `JsonApiConfig` and `Middleware.layerWith` / `schemaErrorsLayer`. Under `"ignore"` the middleware drops unknown names from `fields[TYPE]` before the query decodes, and drops a `fields[TYPE]` for a type the endpoint never returns, instead of answering 400; an endpoint that declares no fieldsets still refuses them. `JsonApiConfig.lenient` turns it on.

Add `Endpoint.withExtensions(endpoint, uris)`, which declares JSON:API extensions one endpoint supports on top of the api-wide `extensions`. `Endpoint.operations` now declares the atomic extension itself, so `/operations` negotiates `ext="https://jsonapi.org/ext/atomic"` without the api-wide option.
