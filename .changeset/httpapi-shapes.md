---
"@thomasfosterau/effect-jsonapi": minor
---

Shapes shared with `HttpApi`: every endpoint constructor (and each `Endpoint.resource` / `Group.resource` endpoint config) takes `identifier`, with `name` its deprecated alias; `Endpoint.collection` requires one of the two. `MediaType.asJsonApi`, `MediaType.asMediaType` and `Endpoint.withExtensions` are dual, so `schema.pipe(MediaType.asJsonApi({ status: 201 }))` and `endpoint.pipe(Endpoint.withExtensions([uri]))` work. `Group.make(resource | name, { topLevel })` with no endpoints makes an empty group, as `HttpApiGroup.make` does.
