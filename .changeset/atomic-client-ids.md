---
"@thomasfosterau/effect-jsonapi": minor
---

`Endpoint.operations` takes `clientId: "optional" | "required"`, as `Endpoint.create` does: every `add` operation then decodes a client-generated `data.id` with its resource's `Id` schema instead of answering it 403. `Atomic.AddOperation`, `Atomic.operationsFor`, `Atomic.Operations` and `Atomic.RequestDocument` take the same option (`Atomic.OperationOptions`), and their types gain a `ClientId` parameter that defaults to `false`.
