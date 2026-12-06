---
"@thomasfosterau/effect-jsonapi": minor
---

`SqlService.make` pages a `Relationship.paginated` relationship's members (its related and relationship endpoints) from their own table, given a `PaginatedStorage` in `relationships`: the target's table and columns, and a column or join table tying each member to the resource. With no `?sort=`, members come in the relationship's declared `order`.
