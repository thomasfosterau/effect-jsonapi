---
"@thomasfosterau/effect-jsonapi": minor
---

Add `Pagination`, pagination styles as one `Pagination.Strategy` value: its `page[*]` fields, errors and profiles, `resolve` for the request's page, and the links and `meta` a served page writes. `Pagination.offset`, `Pagination.number` and `Pagination.cursor` wrap `Query.Page.offset` / `Query.Page.number` and the Cursor Pagination profile; `Pagination.make` builds your own. Every endpoint `page` option (and `Query.schema`'s) takes a strategy, declaring its fields and adding its errors and profiles to the endpoint's. A cursor strategy's `order`, such as a paginated relationship's declared one, refuses other sorts with `UnsupportedSort`.
