---
"@thomasfosterau/effect-jsonapi": minor
---

`OpenApi.fromApi` now gives a named, documented OpenAPI document.

**Every consumer's OpenAPI document changes**, so regenerate anything built from it. What a server accepts and sends does not change.

- Derived schemas are components named after their resource type (`Article`, `ArticleCreatePayload`, `ArticleDocument`, …) instead of being written out at each use. Every error response refers to one `ErrorDocument`. Rename a resource's components with `Resource.make(type, { openApi: { name } })`, or keep them inline with `openApi: false`.
- `Resource.make` and `Resource.extend` take a `description`.
- Every operation has a derived `summary` ("Fetch an article"). Every endpoint constructor takes `openApi: { summary, description, deprecated }`.
- `include`, `sort` and `fields[TYPE]` are documented as comma-separated arrays that list the values the endpoint admits, and `filter: true` as one parameter per field and operator.

One client-side message is different: an error document whose `status` or `code` isn't a string at all fails to decode with "Expected string", where it named the expected literal.
