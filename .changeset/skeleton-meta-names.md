---
"@thomasfosterau/effect-jsonapi": minor
---

The skeleton's `meta` member names are configurable: `Assemble.roleCapabilities(canWrite, names)` and `Assemble.ownedCapabilities({ names })` rename `canEdit` / `canDelete`, `Assemble.collection`'s `totalCountName` (and `Assemble.edgePage`'s) renames `totalCount`, and `ResourceHandlers.make` / `readOnly` / `related` take `metaNames: { totalCount, version }`. `Assemble.CollectionDocument` and `ResourceHandlers.CommittedDocument` gain a type parameter for the renamed member; the defaults are unchanged.
