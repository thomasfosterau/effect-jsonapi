---
"@thomasfosterau/effect-jsonapi": minor
---

`McpTools.fromApi` (from `@thomasfosterau/effect-jsonapi/McpTools`) derives MCP tools and resource templates from an api: `list_<type>`, `get_resource` and `follow_relationship`, and opt-in write tools with idempotency keys and dry runs. A tool call runs through the api's own router, so its policies and validation apply as they do over HTTP.

`SqlService.rollback` runs a write in a transaction and undoes it, for the tools' dry runs.
