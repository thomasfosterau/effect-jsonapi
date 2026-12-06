---
"@thomasfosterau/effect-jsonapi": patch
---

`Assemble` checks the relationship values it reads instead of asserting their shape. `relationshipRefs` and `Assemble.relationship` skip identifiers without a string `type` and `id`, and treat `data` that isn't resource linkage as absent. `stringifyLinks` coerces only the relationship link members it can read and leaves any other member as it was. The document builders fail with a defect that names the resource when a relationship isn't an object with resource-linkage `data`, which they previously passed on to the response encoder. A capability hook given an included resource without `attributes` sees them as empty.
