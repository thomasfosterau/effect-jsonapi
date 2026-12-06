---
"@thomasfosterau/effect-jsonapi": minor
---

`ResourceService.layer` and `ResourceService.operationsLayer` pass `missingTarget` the identifier's JSON pointer in the request as a second argument, for the error's `source.pointer`. `operationsLayer` no longer checks the linkage of a relationship `remove` operation, since removing an absent member succeeds, and `ResourceService.writes` given a service value now infers no build error or requirement when written inline in the list.
