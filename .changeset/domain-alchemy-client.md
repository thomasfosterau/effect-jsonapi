---
"@thomasfosterau/effect-jsonapi-domain": minor
---

Send a resource's writes through an Alchemy Domain aggregate's client: `Commands.service` takes the aggregate as `client`, so the views and policies of a model hosted by effect-domain's `DomainPlatform` run and commit with each write. Kernel failures are now matched by tag and fields, so effect-domain's `DomainErrors` map to the same JSON:API errors, and `rejection` no longer receives them in its type.
