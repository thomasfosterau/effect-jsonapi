---
"@thomasfosterau/effect-jsonapi": minor
---

A client can ask how many members a to-many relationship has: `?withCount=comments,tags`.

- `countable` on `Relationship.many`, `paginated` and `toMany` says which relationships may be counted. The count is a typed member of the relationship's `meta`: `count`, or the name `countable` gives.
- `withCount` on `Endpoint.get`, `Endpoint.list` and `Query.schema` turns the parameter on, for every countable relationship or an allow-list, under another parameter name if you like. Any other relationship is a 400 whose `meta.countableRelationships` lists the ones to choose from.
- `ResourceService.Service` has an optional `count`, which an endpoint with `withCount` needs. `SqlService.make` counts with one `GROUP BY` per relationship. `ResourceService.Complete` now requires `count`, so a hand-written `Complete` has to add it.
- The related collection of a countable relationship has the count in its top-level `meta`.

`Endpoint.get`, `Endpoint.list` and some `Relationship` types have a new type parameter, which matters only where you write their type arguments out.
