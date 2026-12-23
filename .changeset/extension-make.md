---
"@thomasfosterau/effect-jsonapi": minor
---

`Extension.make` declares a JSON:API [extension](https://jsonapi.org/format/1.1/#extensions) of your own: its URI, namespace, and typed members and query parameters.

- `Resource.make(type, { extensions: [Versioning] })` adds its members to the resource object, its relationship objects, the create and update payloads, and the atomic `add` and `update` operations. `Document.extend(derived, { extensions })` adds its document members, and `Query.extend(derived, Versioning.query)` its parameters.
- `Middleware.layer` negotiates it on every endpoint whose schemas carry it. Its members are sent only to a request whose `Accept` asks for the extension, with the URI in the response's `ext`. A request that uses one without naming the extension is a 400 for each.
- A client from `Client.make` names the extensions of the endpoint it calls. `Client.mediaType` and the other `extensions` options also take an `Extension`.
- Conformance rules `spec/content-negotiation/applied-extension-named` and `spec/content-negotiation/unsupported-content-type-extension`. The second runs against every api with a write endpoint, so a server that accepts an unsupported `ext` in `Content-Type` now fails the kit.

`Resource.make` and `Resource.extend` have a new type parameter, which matters only where you write their type arguments out.
