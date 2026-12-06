---
"@thomasfosterau/effect-jsonapi": minor
---

The endpoint constructors take `params` and `headers`, as `HttpApiEndpoint` does: extra path parameters for a custom `path` (`/tenants/:tenant/articles/:id`) beside the derived `:id`, and request headers, merged with `Idempotency-Key` where `idempotency` is on. Handlers receive them typed, the client sends them and OpenAPI documents them. `Endpoint.resource` and `Group.resource` take both resource-wide and per CRUD endpoint.
