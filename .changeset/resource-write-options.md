---
"@thomasfosterau/effect-jsonapi": minor
---

`Endpoint.resource` and `Group.resource` thread the write constructors' options into the endpoints they generate. `endpoints.create` takes `clientId` (`Endpoint.CreateConfig`), and each relationship's config takes `update`, `add` and `remove` (`Endpoint.RelationshipWriteConfig`): `success`, `status`, `payloadMediaType`, `idempotency`, and `include` / `fields` on `update` and `add`. The generated endpoints' types follow each option.
