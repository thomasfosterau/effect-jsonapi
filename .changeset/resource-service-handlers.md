---
"@thomasfosterau/effect-jsonapi": minor
---

`ResourceService.layer` takes a `handlers` option that implements some of the group's endpoints by hand, as `HttpApiBuilder.group` does, and serves the rest over the service. Actions and endpoints with an overridden `success` no longer need the whole group written by hand.
