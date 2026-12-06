---
"@thomasfosterau/effect-jsonapi": minor
---

Add `ResourceService.operationsLayer` and `ResourceService.writes`: an atomic operations endpoint implemented over the same `ResourceService` services the REST writes use, so each write is implemented once. Operations run in order through `create` / `update` / `delete` and the relationship writes, with `lid`s resolved (an unknown `lid` is a 400), inside an optional `transaction`, with `missingTarget` checked as in `ResourceService.layer`.
