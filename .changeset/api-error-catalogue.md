---
"@thomasfosterau/effect-jsonapi": minor
---

`ApiError` gains a class for every `HttpApiError` status it lacked, with the same names and statuses: `Unauthorized`, `NotFound`, `MethodNotAllowed`, `RequestTimeout`, `Gone`, `UnprocessableEntity`, `InternalServerError`, `NotImplemented` and `ServiceUnavailable`. Each, like `Forbidden`, `NotAcceptable` and `UnsupportedMediaType` now, takes an optional `detail`. `ServerErrors.NotFound`, `ServerErrors.Unauthorized` and `ServerErrors.Forbidden` are deprecated in favour of them; `ServerErrors.fromTaggedError` maps both.
