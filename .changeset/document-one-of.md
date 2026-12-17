---
"@thomasfosterau/effect-jsonapi": minor
---

`Document.Document` now rejects a document that mixes shapes on decode: `data` beside `errors`, and `included` without `data`, as JSON:API 1.1 §Top Level requires. Before, the union decoded such a document as its first matching arm and dropped the other members. Each arm of the `Document` interface now declares the other shapes' members as absent (`Schema.optionalKey(Schema.Never)`).
