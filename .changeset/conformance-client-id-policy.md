---
"@thomasfosterau/effect-jsonapi": patch
---

The conformance kit's client-generated id rules read `supported` from the create endpoint's declared `clientId` policy when a fixture's `clientId` leaves it out. Pass `supported` for a create whose `payload` is overridden, which declares no policy. `Annotations.Operation`'s `create` kind carries that `clientId`.
