---
"@thomasfosterau/effect-jsonapi": minor
---

`ResourceService.layer` now walks `?include=` as deep as each endpoint's deepest legal include path. Before, the walk stopped at three hops while an `Include.Surface` can legalise up to six, so a deeper path answered 200 with its far resources missing from `included`. A `resolve.depth` shorter than an endpoint's deepest legal path is now a defect when the layer is built. To fix it, raise `resolve.depth` or drop it.
