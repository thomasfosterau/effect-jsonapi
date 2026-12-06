---
"@thomasfosterau/effect-jsonapi": minor
---

Layer names follow Effect's `layerX` convention: `Middleware.layerContentNegotiation(options?)`, `Middleware.layerSchemaErrors(options?)`, `Middleware.layerCreatedLocation`, `Middleware.layerContentNegotiationPassthrough`, `Registry.layerPlatform` and `Registry.layerFamily`. The old names (`ContentNegotiationLive`, `contentNegotiationLayer`, `SchemaErrorsLive`, `schemaErrorsLayer`, `CreatedLocationLive`, `ContentNegotiationPassthrough`, `platformLayer`, `familyLayer`) are deprecated aliases. `SchemaErrors`' doc comment now carries what `SchemaErrorsLive`'s described.
