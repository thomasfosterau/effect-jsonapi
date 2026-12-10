---
"@thomasfosterau/effect-jsonapi": patch
---

`Document.Wire` keeps `Option` members as `Option` (mapping their value) instead of recursing into the `Option` object's methods, so a client of an `OptionFromNullOr` attribute sees `Option<A>` rather than a mangled structural type.
