---
"@thomasfosterau/effect-jsonapi": minor
---

`ResourceService.layer` takes a `jsonapi` option (e.g. `Document.v1_1`) that every document it answers carries. Its linkage documents now resolve `?include=` from the relationship, as the specification roots those paths: `include=tags` on `/articles/1/relationships/tags` includes the tags themselves, and `comments.author` their authors. Before, nothing was included. A linkage document also carries a `related` link when the group declares that relationship's related endpoint.
