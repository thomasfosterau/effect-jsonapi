---
"@thomasfosterau/effect-jsonapi": minor
---

Some type parameters that nothing depended on are gone. Calls are unaffected; this matters only where you write the type arguments out.

- `Resource.annotations` and `Client.ifMatch` have none, `Assemble.edgePage` no longer has `V`, and `ResourceService.includeTarget` no longer has `Id`.
- `Client.decodeInput` takes the decoded type, encoded type and decoding services in place of the schema type.
- `Document.NoMembers` names the empty object type that defaults such as an endpoint's `Params` and `Headers` use. It is the same type as `Record<never, never>`, which inferred types showed before.
