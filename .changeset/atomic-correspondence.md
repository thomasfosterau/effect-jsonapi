---
"@thomasfosterau/effect-jsonapi": minor
---

Add `Group.operations(groups)`, an atomic operations endpoint derived from the api's write endpoints: it accepts exactly one operation per write (`create` → `add` with the same `clientId`, `update` → `update`, `delete` → `remove`, and each relationship write → that relationship's operation), typed from the groups, and declares those writes' errors. The write constructors and `Endpoint.resource` / `Group.resource` configs take `atomic: false` to serve a write over REST alone. `Endpoint.operations`' shared options are exported as `Endpoint.OperationsOptions`.
