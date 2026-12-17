---
"@thomasfosterau/effect-jsonapi": minor
---

`Middleware.acceptIsAcceptable` (and so `Middleware.ContentNegotiation` and `Middleware.negotiate`) no longer lets a wildcard lift JSON:API §5's 406. `Accept: application/vnd.api+json;charset=utf-8, */*` is now refused, as `Negotiation.make` already refused it. A wildcard satisfies only an `Accept` that names no JSON:API instance, and a wildcard weighted `q=0` no longer counts as acceptance.
