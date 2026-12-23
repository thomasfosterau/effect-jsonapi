# MCP tools

`McpTools.fromApi` derives [Model Context Protocol](https://modelcontextprotocol.io) tools from an api you already serve, for `effect/ai`'s `McpServer`. The resources describe the schemas, filters and descriptions once, and a tool call is a request through the api's own router, in process: whatever the api hides, refuses or validates over HTTP, it does for a tool too. It is published only as the `@thomasfosterau/effect-jsonapi/McpTools` subpath, so the root never loads `effect/ai`.

```ts
import * as McpTools from "@thomasfosterau/effect-jsonapi/McpTools";

const tools = McpTools.fromApi(Api, ApiLive);

const McpLive = McpServer.layerHttp({ name: "blog", version: "1.0.0", path: "/mcp" }).pipe(
  Layer.provideMerge(tools.layer),
);
```

`ApiLive` is the layer you serve: `HttpApiBuilder.layer(Api)` or `Registry.layer(Api, families)`, with everything it needs provided. `tools.layer` registers the tools and resource templates; `tools.toolkit` and `tools.handlers` are the same tools for `LanguageModel`.

## Read tools

| Tool | From |
| --- | --- |
| `list_<type>` | Each collection endpoint, with its declared filters and sort fields spelled out. `list: "combined"` gives one `list_resources` that takes the `type` instead. |
| `get_resource` | Every `Endpoint.get` at `/…/:id`, by `type` and `id`. |
| `follow_relationship` | Every `Endpoint.related` at `/…/:id/…`, by `type`, `id` and `relationship`. |

A result's `structuredContent` is `{ document, nextCursor }`, where `document` is the api's own JSON:API document; the text block beside it holds only identifiers. Descriptions come from the endpoints' [`openApi`](endpoints.md#the-openapi-document) text and the resources' `description`, never from stored data.

- **Pages.** No call returns more than `maxPageSize` resources (25 by default), however the endpoint pages, or if it doesn't. `nextCursor` goes back as `cursor` with the other arguments unchanged. An endpoint whose own cap is below the size asked for serves its default size.
- **Includes** are off. `include: { maxDepth: 1 }` admits the endpoints' include paths of at most that many relationships.
- **Groups.** `groups: ["articles"]` limits the read tools to those groups. The types in them can still link to other types.

## Write tools

Writes are opt-in, endpoint by endpoint. Actions are named the same way, and one served by `GET` is a read-only tool.

```ts
const tools = McpTools.fromApi(Api, ApiLive, {
  writes: { articles: ["create", "update", "publish"] },
  headers: Effect.map(Caller, (caller) => ({ authorization: `Bearer ${caller.token}` })),
  rollback: SqlService.rollback,
});
```

Each tool is `<endpoint>_<type>` (`create_articles`, `publish_articles`) and takes the endpoint's payload as `document`. Creating and adding relationship members are marked additive; every other write carries `destructiveHint: true`.

- **Idempotency.** Every write tool requires an `idempotencyKey`, so its endpoint must declare [`idempotency`](endpoints.md#idempotent-writes-idempotency-key). A repeated key answers the first result with `replayed: true` and writes nothing. `Idempotency.layer` tells callers apart by their `Authorization` and `Cookie` headers, which is why `writes` requires `headers`.
- **Preconditions.** Where the endpoint declares `preconditions`, the tool takes the `etag` a read gave as `ifMatch`.
- **Dry runs.** With `rollback`, each write tool takes `dryRun: true`: the write runs and is undone, and the answer holds the document it would have given and `changes`, a JSON Patch of the resource. The idempotency key stays unused, so the real call can send the same one.

> [!WARNING]
> `rollback` undoes only what it covers. `SqlService.rollback` covers what runs on the `SqlClient` it is built with, so provide one `SqlClient` layer to the whole of `tools.layer`; an api with another client inside it commits its dry runs. Mail, queues and other calls out of the database still happen. An id or a timestamp minted by the write can differ in the real call.

## Callers and scopes

What the api needs from each request (a current user, say) stays a requirement of `tools.layer`: provide it with `McpServer.middleware`, from the MCP request's own credentials. `headers` can read the same services to forward them to the api.

Each tool carries the scope it needs as the `McpTools.Scopes` annotation, `articles:read` or `articles:write` unless `scope` names it. A tool over several types lists one for each, any of which is enough for its own type. Nothing here enforces them; read the annotation to filter `tools/list`, or to answer 403 `insufficient_scope`.

## Resource templates

`templates` gives a type the canonical URL that MCP clients can read it by:

```ts
McpTools.fromApi(Api, ApiLive, {
  templates: { articles: "https://example.com/articles/{id}" },
});
```
