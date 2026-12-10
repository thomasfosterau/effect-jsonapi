---
"@thomasfosterau/effect-jsonapi": patch
---

`ApiError.toDocument` checks that an error's wire schema encodes to an error document, and throws a declaration error naming the error's tag when it doesn't.
