---
"@thomasfosterau/effect-jsonapi": minor
---

`Client.makeWith`, `Client.group` and `Client.endpoint` mirror `HttpApiClient`'s constructors with the JSON:API negotiation, redirects and `decodeErrors` applied, and `Client.urlBuilder` is `HttpApiClient.urlBuilder`. A client made with `decodeErrors: true` now names `Client.ErrorResponse` in its error type, so `Effect.catchTag("ErrorResponse", …)` type-checks.
