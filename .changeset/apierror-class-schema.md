---
"@thomasfosterau/effect-jsonapi": minor
---

An `ApiError.make` class is now the endpoint error schema itself, as an `HttpApiError.Problem` class is: it encodes to its JSON:API error document, carries its status and the JSON:API media type, and can be passed as the `error` of a plain `HttpApiEndpoint` or `HttpApiMiddleware.Service`. An instance that reaches the router undeclared answers with its document too (`HttpServerRespondable`), and a 4xx error is ignored by error reporters.

`ErrorClass.wire` still works and returns the class. Breaking: `Schema.encode(SomeApiError)` now yields the error document instead of `{ _tag, ...fields }`; use `Schema.TaggedStruct(tag, SomeApiError.fields)` for the old shape.
