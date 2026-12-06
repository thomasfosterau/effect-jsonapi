---
"@thomasfosterau/effect-jsonapi": minor
---

`Group.resource` accepts a `Pagination.Strategy` (and the `Filter` grammar) as `page` / `filter` at the type level, as `Endpoint.resource` does, so its generated `list` and paged relationship endpoints carry the strategy's errors.

`ResourceService.layer` pages through the endpoint's strategy: it resolves the request's page with it (answering the strategy's errors, such as a cursor page over `maxSize`), hands the service the result as `ListQuery.pagination`, and writes the document's links and `meta` with it, so a cursor-paged `list` or related endpoint is served with the profile's links. `ResourceService.Page` gains `served`, what the strategy writes from (`{ total }` by default), and its `total` is optional for a cursor page.
