---
"@thomasfosterau/effect-jsonapi": minor
---

Add `Resource.make(type, { clientId })`: a resource's own client-generated id policy (`"optional"`, `"required"` or `false`, the default). Its `createPayload` declares `data.id` to match, and `Endpoint.create`, `Group.resource`, the atomic `add` (`Atomic.AddOperation`, `Atomic.Operations`, `Atomic.RequestDocument`, `Endpoint.operations`, `Group.operations`) and the client follow it unless an endpoint's own `clientId` overrides it. The resource definition exposes it as `clientId`, and `Resource.ClientIdOf` reads it at the type level.

Breaking at the type level: `Resource.Resource` and `Resource.Parameter` take a sixth type parameter, and `Endpoint.create` takes a new one after `IdSchema`, so explicit type arguments after it shift by one. `Atomic.Operations`, `Atomic.RequestDocument` and `Atomic.Operation` default their `ClientId` to each resource's own policy.
