---
"@thomasfosterau/effect-jsonapi": minor
---

`Endpoint.updateRelationship` and `Endpoint.addRelationship` take `include` and `fields` as `Endpoint.getRelationship` does (`Endpoint.RelationshipWriteReadOptions`): `?include=` paths rooted at the relationship make the success a compound linkage document, and `?fields[TYPE]=` narrows its `included` members. No query is declared until `include` is on. Both constructors gain `Include` and `Fields` type parameters before `Success`.
