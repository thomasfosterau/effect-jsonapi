---
"@thomasfosterau/effect-jsonapi": minor
---

The endpoint constructors, `Endpoint.resource` and `Group.resource` take their errors as `error`, as `HttpApiEndpoint` does: one error schema or a list, `ApiError` classes or any other error schema (an `HttpApiError` class, say). `errors` still works and is deprecated. Pagination strategies accept any error schema too.

Breaking: `Endpoint.ErrorClass` and `Pagination.ErrorClass` are now `Schema.Top`, and `Endpoint.Wires<Errors>` is the union of the declared schemas rather than a tuple of `wire`s.
