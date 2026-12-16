---
"@thomasfosterau/effect-jsonapi": minor
---

Keep `?include=` behind a service's authorisation.

- `ResourceService.authorize(resource, service, { read, related, write })` wraps a service in one policy that governs `find`, `findMany`, `list`, `related` and every write together: `read.visible` serves, redacts or hides each resource a read answers, `read.hidden` is the failure for a hidden one, `related` filters a related page's members, and `write` runs before each write. A write to a resource the read policy hides fails with `read.hidden`.
- `ResourceService.includeTarget` no longer loads through a built-in service's `findMany` (`ResourceService.memory`, `SqlService.make`) when the service's `find` has been replaced, as in `{ ...service, find: authorisedFind }`: it loads through that `find` instead, so an included resource can no longer bypass it. A `findMany` you write yourself is still used as given.

To migrate, wrap services with `ResourceService.authorize` rather than replacing `find` alone. A wrapper that deliberately pairs a new `find` with the built-in `findMany` now loads per id; pass a `findMany` of your own to keep batching.
