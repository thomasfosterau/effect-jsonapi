---
"@thomasfosterau/effect-jsonapi": patch
---

Conformance rule runners now execute under `Effect.fn` named spans, so a traced `Conformance.verify` run shows one span per rule id instead of an anonymous generator per rule.
