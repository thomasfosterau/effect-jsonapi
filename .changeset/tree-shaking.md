---
"@thomasfosterau/effect-jsonapi": patch
"@thomasfosterau/effect-jsonapi-domain": patch
---

Bundlers now drop the parts of the library an app doesn't use. Importing one module from the root entry kept all of it, and all it reached, so a browser that used the client also shipped the server's middleware. `dist/` has one file per module, and the calls each makes while loading are marked pure.
