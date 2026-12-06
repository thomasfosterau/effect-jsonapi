---
"@thomasfosterau/effect-jsonapi": minor
---

Add `Handlers.withSelfLink({ base })`, which fills the top-level `links.self` of the document a handler answers with the request's URL (path and query, under `base` when given). A `self` the handler set is kept, and a handler that answers 204 is left alone.
