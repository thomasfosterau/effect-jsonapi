---
"@thomasfosterau/effect-jsonapi": minor
---

Request-time policy can be set per group or endpoint with the `JsonApiConfig.Override` annotation (`group.annotate(JsonApiConfig.Override, { acceptWithoutJsonApi: "serve" })`), the way `HttpApi.ParseOptions` is set: the middleware reads it on each request, the endpoint's beating the group's, which beats the layer's. `JsonApiConfig.resolve` lays a group's and an endpoint's overrides over a policy, for middleware of your own.

The new `Annotations` module exports the endpoint annotation keys the package reads (`Operation`, `LinkRoute`, `Extensions`, `ServedTypes`, `PathIdentified`, `Paging`), so a hand-built `HttpApiEndpoint` can opt into `ResourceService` dispatch, `Handlers.links`, extension negotiation and the middleware's 409 answers.
