---
"@thomasfosterau/effect-jsonapi": minor
---

The conformance kit has two new spec-tier rules for mutating runs. They probe create and update endpoints that declare `include` or `fields[TYPE]`. `spec/document/included-on-include-write` sends `?include=` and wants a top-level `included` array in the answer. `spec/query/sparse-fieldsets-empty-write` sends an empty `fields[TYPE]` for the written resource's type and wants that resource answered with no `attributes` or `relationships`. A 202, a 204 or a document without primary data decides neither rule. A run that previously passed can now fail on these rules.
