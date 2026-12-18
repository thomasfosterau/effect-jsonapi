---
"@thomasfosterau/effect-jsonapi": minor
---

Support clients that cannot send `PATCH`, per jsonapi.org's "Supporting Clients Lacking PATCH" recommendation: `Middleware.layerMethodOverride({ allow })` routes a `POST` carrying `X-HTTP-Method-Override` as the method it names, before the router matches — merge it beside the api's routes, since route matching happens ahead of any `HttpApiMiddleware`. Only a `POST` is overridden, and only with a method in the allow-list; a `GET` never is, and `Vary` is untouched. The header is not a CORS-safelisted request header, so a browser client's preflight must name it in `Access-Control-Allow-Headers` and allow `POST`.

`Client.make`'s `methodOverride` option (and `makeWith`, `group`, `endpoint`) sends a `PATCH` as a `POST` named that way, so a client and a server from this package agree without further wiring.
