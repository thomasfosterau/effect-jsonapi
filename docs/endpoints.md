# Errors and endpoints

```ts
class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
  status: 404,
  code: "not_found",
  title: "Resource not found",
  fields: { id: Schema.String }, // typed fields, round-tripped through the wire
  detail: (e) => `Article ${e.id} not found`,
}) {}
```

One declaration gives you all of:

- a **tagged error class**: `Effect.fail(new ArticleNotFound({ id }))`, `Effect.catchTag("ArticleNotFound", …)`
- an **error schema** whose encoded form is a JSON:API error document. The class is that schema, as an `HttpApiError.Problem` class is, so it goes straight into a plain `HttpApiEndpoint` or `HttpApiMiddleware.Service` as its `error` (`ArticleNotFound.wire` names the same schema):

  ```json
  {
    "errors": [
      {
        "status": "404",
        "code": "not_found",
        "title": "Resource not found",
        "detail": "Article 42 not found",
        "meta": { "id": "42" }
      }
    ]
  }
  ```

- the **HTTP status** and OpenAPI documentation for free, and the same document when an instance reaches the router from a route that never declared it.

`ApiError` predefines a class for each `HttpApiError` status, with the same name: `BadRequest` (400), `Unauthorized` (401), `Forbidden` (403), `NotFound` (404), `MethodNotAllowed` (405), `NotAcceptable` (406), `RequestTimeout` (408), `Conflict` (409), `Gone` (410), `UnprocessableEntity` (422), `InternalServerError` (500), `NotImplemented` (501) and `ServiceUnavailable` (503), plus `UnsupportedMediaType` (415). Each takes an optional `detail`.

Every endpoint constructor takes its errors as `error`, the way `HttpApiEndpoint` does: one error schema or a list. `ApiError` classes answer with error documents, and any other error schema, such as `HttpApiError.Forbidden`, answers as it declares. `errors` is the deprecated name for the same option.

```ts skip-type-checking
Endpoint.get(Article, { error: ArticleNotFound });
Endpoint.delete(Article, { error: [ArticleNotFound, HttpApiError.Forbidden] });
```

They also take `params` and `headers` as `HttpApiEndpoint` does, as fields. `params` adds path parameters beside the derived `:id` for a custom `path`. `headers` declares request headers, named in lower case, and is merged with `Idempotency-Key` where `idempotency` is on. Handlers receive both typed, the derived client sends them, and OpenAPI documents them. `Endpoint.resource` and `Group.resource` take both resource-wide and per CRUD endpoint, where the endpoint's replaces the resource-wide one.

```ts skip-type-checking
Endpoint.get(Article, {
  path: "/tenants/:tenant/articles/:id",
  params: { tenant: Schema.String },
  headers: { "if-none-match": Schema.optionalKey(Schema.String) },
});
```

The rest of the error object is optional too. `id` names this occurrence (a correlation or trace id), `links` carries `type` (the kind of error, the way a profile brands its errors) and `about`, and `meta` reshapes the error object's `meta`, which otherwise holds the fields. Give `fromMeta` when the shaped `meta` no longer holds each field under its own name, so a client can still reconstruct the error:

```ts
const PageMeta = Schema.Struct({ page: Schema.Struct({ maxSize: Schema.Int }) });

class MaxSizeExceeded extends ApiError.make<MaxSizeExceeded>()("MaxSizeExceeded", {
  status: 400,
  fields: { maxSize: Schema.Int, traceId: Schema.String },
  id: (e) => e.traceId,
  links: { type: "https://jsonapi.org/profiles/ethanresnick/cursor-pagination/max-size-exceeded" },
  meta: (e) => ({ page: { maxSize: e.maxSize }, traceId: e.traceId }),
  fromMeta: (meta) => ({
    maxSize: Option.getOrUndefined(Schema.decodeUnknownOption(PageMeta)(meta))?.page.maxSize,
    traceId: meta.traceId,
  }),
    maxSize: (meta.page as { maxSize?: unknown })?.maxSize,
    traceId: meta.traceId,
  }),
  source: { parameter: "page[size]" },
}) {}
```

## Endpoints & groups — conventions baked in

```ts
const articles = Group.make(
  Article,
  // GET /articles/:id?include=author,tags&fields[articles]=title
  Endpoint.get(Article, {
    include: true,
    fields: true,
    error: [ArticleNotFound],
  }),
  // GET /articles?sort=-createdAt&page[offset]=0&page[limit]=10&filter[author]=9
  // (`filter[f]=v` is `eq`, `filter[f]=a,b` is `in`, `filter[f][gt]=v` an operator)
  Endpoint.list(Article, {
    include: true,
    sort: ["createdAt", "title"],
    page: Query.Page.Offset,
    filter: { author: Schema.optionalKey(Schema.String) },
    meta: Schema.Struct({ total: Schema.Int }),
  }),
  // POST /articles → 201 (client may send a lid; the required author relationship must be present)
  Endpoint.create(Article, { error: [TitleTaken] }),
  // PATCH /articles/:id (partial attributes)
  Endpoint.update(Article, { error: [ArticleNotFound] }),
  // DELETE /articles/:id → 204
  Endpoint.delete(Article, { error: [ArticleNotFound] }),
  // GET /articles/:id/comments — the paginated related collection
  Endpoint.related(Article, "comments", {
    page: Query.Page.Offset,
    error: [ArticleNotFound],
  }),
  // PATCH /articles/:id/relationships/author — replace the author
  Endpoint.updateRelationship(Article, "author", { error: [ArticleNotFound] }),
);

const Api = HttpApi.make("blog").add(articles);
```

Each constructor names its endpoint after the operation (`"get"`, `"list"`, …); pass `identifier` to choose another, as `HttpApiEndpoint` calls it (`name` is its deprecated alias). Like `HttpApiGroup.make`, `Group.make(resource)` or `Group.make("name")` with no endpoints makes an empty group, optionally `{ topLevel: true }`, which `.add(…)` fills.

## The create's `Location` header

A `201` from `Endpoint.create` carries a `Location` header naming the created resource (JSON:API v1.1 §Creating Resources → 201 Created, a SHOULD). Nothing in the handler sets it: the `Middleware.CreatedLocation` middleware the constructor attaches copies it, verbatim, from the document the endpoint encoded — the created resource's `data.links.self`, or, when the resource has none, the document's top-level `links.self` (a link object contributes its `href`). Give the created resource its own `self` link and the spec's MUST — when the resource carries `links.self`, it and `Location` match — holds by construction:

```ts
// In the `create` handler, once the new `article` is stored:
const self = `/articles/${article.id}`;
// 201, `Location: /articles/42`, and `data.links.self` the same URL
return Effect.succeed(Handlers.data({ ...article, links: { self } }, { self }));
```

With neither link the header is omitted, and so is a link that isn't a URI-reference (a space, a control character or a non-ASCII character in it), rather than sent malformed. Only a `201` is touched: a create answering another [`status`](#overriding-the-write-status) is left alone, as is a response that already carries `Location`, and a body that isn't a JSON document (or isn't settled bytes) passes through unchanged rather than failing the request. The middleware sits inside `Idempotency.Middleware`, so a [replayed](#idempotent-writes-idempotency-key) `201` keeps its `Location`. `Middleware.layer`, `Middleware.layerWith` and `Middleware.layerHostNegotiated` all provide it, and `Registry.layer` / `Registry.webHandler` provide it beneath whatever `middleware` they are given; any other api that composes its own middleware set adds `Middleware.layerCreatedLocation`. The header is not declared on the endpoint, so the typed client does not surface it.

## Client-generated ids

`Endpoint.create`'s default payload refuses a `data.id` with 403 (§Client-Generated IDs). To accept one, say so:

```ts
// POST /articles with { data: { type: "articles", id: "…", attributes: … } }
Endpoint.create(Article, { clientId: "optional", error: [ApiError.DuplicateId] });
```

`"optional"` lets the server assign an id when the client sends none; `"required"` insists on one. The id is decoded with the resource's `Id` schema, and every other member is the default payload's, so an undeclared attribute is still a 400. A handler answers a taken id with `ApiError.DuplicateId`, the spec's 409, whose `source.pointer` is `/data/id`. For a narrower id schema (a UUID), build the payload with `Resource.clientIdPayload(Article, { id })` and pass it as `payload`.

When every write path for a resource should take client ids, set the policy on the resource instead:

```ts
const Article = Resource.make("articles", {
  attributes: { title: Schema.String },
  clientId: "optional",
});
```

Its `createPayload` then declares `data.id`, and `Endpoint.create`, `Group.resource`, `Group.flat`, the atomic `add` and the client follow it. An endpoint's own `clientId` still overrides it, `false` included. `Resource.extend` does not inherit it.

## Overriding the write payload

`Endpoint.create` and `Endpoint.update` bind their request body to the resource's `createPayload` / `updatePayload` — the nested JSON:API envelope — which is what a spec-compliant client sends. Some apis deliberately keep a **flat** write contract instead: a command input carrying foreign-key ids or nested arrays that JSON:API's relationship-linkage model can't express, while still _answering_ with JSON:API documents.

Pass `payload` to supply that schema. It defaults to today's envelope, so existing endpoints are unchanged; only the request body moves — path, params, success document, errors and middleware stay exactly as they were.

```ts
// POST /articles with a flat body: { title, body }
Endpoint.create(Article, { payload: Article.createInput });

// PATCH /articles/:id with a flat body: { id, title?, body? }
// (the payload's `id` stays the validation authority; the path `:id` is the routing key)
Endpoint.update(Article, { payload: Article.updateInput, error: [ArticleNotFound] });
```

Any schema works, not just the derived projections — reach for your own when the create needs fields the resource doesn't carry:

```ts
Endpoint.create(Article, {
  payload: Schema.Struct({ title: Schema.NonEmptyString, authorId: Schema.String }),
});
```

The same option is available per-endpoint when generating a whole group, so a `Group.resource` call site can adopt flat writes without giving up the generated surface:

```ts
const articles = Group.resource(Article, {
  endpoints: {
    create: { payload: Article.createInput },
    update: { payload: Article.updateInput },
  },
});
```

## Overriding the success document

`Endpoint.get`, `create` and `update` bind their response to the resource's `document()`, and `Endpoint.list` to its `collection()` — the resource is the single source of truth for what a handler returns. Some apis need the response to be a **wire variant** of the resource rather than the resource itself: the assembler stringifies every link before the document leaves the server, so `links.self` is a plain string on the wire, while the resource's own `links.self` is `Document.Link`, which decodes an absolute reference to a `URL`. A generated client then hands every call site a `URL` where it wants a `string`.

Pass `success` to supply that schema. It defaults to today's `document()` / `collection()`, so existing endpoints are unchanged; only the response moves — path, params, query parameters, request payload, errors and middleware stay exactly as they were. Any schema works, exactly as with `payload`: the document envelope is untouched, so `Handlers.offsetPaginationLinks` and the rest of the handler helpers still apply.

With `include` on (`true` or a `Query.IncludeOptions`), the default document's `included` covers every type a legal include path reaches, not only the resource's direct targets (see [Constraining the advertised include paths](query.md#constraining-the-advertised-include-paths)). A hand-written `success` replaces that union with whatever its own `included` admits, and `Document.DataDocument` / `CollectionDocument` admit nothing in `included` unless you pass the union. So an override on an endpoint that advertises `comments.author` must admit `Comment` and `Person` itself, or the response for that path fails to encode. `Include.included(Article, { include })` builds that union: given the resource and the endpoint's `include` option, it returns the `included` union the default document binds when the endpoint does not declare `fields` (with `fields: true` the default's members are partial, and the helper's stay strict), so it follows the relationship graph rather than drifting from it. A widened `include: boolean` gives what either value admits, as `get` / `list` / `related` do. For a `related` endpoint pass the relationship's target (a `Resource.family` target is passed as the family itself), and for `collection` / `polymorphic` the array of members (`family.members`). The members form mirrors those endpoints, which also give what either value admits under a widened `include: boolean`. Under a declared `Include.Surface` every form returns the surface's own `included`, which is exactly what each endpoint binds. The `Group.resource` example below, whose `get` and `list` default to `include: true`, uses it. On an endpoint that declares `fields`, a hand-written `success` also replaces the default's partial attributes (see [Sparse fieldsets and the default document](handlers.md#sparse-fieldsets-and-the-default-document)).

```ts
// The wire variant: the resource, with its link members narrowed to plain strings
const WireArticle = Schema.Struct({
  ...Article.fields,
  links: Schema.optionalKey(Schema.Struct({ self: Schema.optionalKey(Schema.String) })),
});

// GET /articles/:id → 200, { data: { …, links: { self: "https://…" } } } — `self` a string
Endpoint.get(Article, { success: Document.DataDocument(WireArticle), error: [ArticleNotFound] });

// GET /articles → 200, the collection of the same
Endpoint.list(Article, {
  success: Document.CollectionDocument(WireArticle),
  page: Query.Page.Offset,
});
```

The same option is available per-endpoint when generating a whole group, so a `Group.resource` call site can adopt the wire variant without giving up the generated surface:

```ts
// The `included` union `Endpoint.get(Article, { include: true })` binds by default
const included = Include.included(Article, { include: true });

const articles = Group.resource(Article, {
  endpoints: {
    // `Group.resource` turns `include: true` on for `get` and `list`: their documents
    // admit what `Article`'s include paths reach (`Person` and `Tag`).
    get: { success: Document.DataDocument(WireArticle, { included }) },
    list: { success: Document.CollectionDocument(WireArticle, { included }) },
    create: { success: Document.DataDocument(WireArticle) },
    update: { success: Document.DataDocument(WireArticle) },
  },
});
```

To change one top-level member and keep the derived `included` union and partial fieldsets, pass a function of the derived document. `Document.extend` sets `meta` and / or `links`:

```ts
Endpoint.list(Article, {
  include: true,
  success: (derived) => Document.extend(derived, { meta: Schema.Struct({ total: Schema.Int }) }),
});
```

`payload` takes a function of its derived default the same way.

## Compound documents from a write

A create or update answers with the resource as primary data, and §Inclusion of Related Resources and §Sparse Fieldsets apply to it as to a fetch: `POST /articles?include=author` returns the created article and its author in one round trip. `Endpoint.create` and `Endpoint.update` take `include` and `fields` as `Endpoint.get` does, and then declare the query, widen the default document's `included` and hand the handler `query.include` / `query.fields`. Both are off by default, so a write that doesn't declare them still answers `?include=` with a 400. `query` overrides or extends the composed query.

```ts
Endpoint.create(Article, { include: true, fields: true });
// .handle("create", ({ payload, query }) =>
//   save(payload).pipe(Effect.map((article) =>
//     Handlers.data(article, { included, onResource: Handlers.project(query.fields) }))))

Group.resource(Article, { endpoints: { create: { include: true } } });
```

Under `Group.resource` / `Endpoint.resource` they are per-endpoint options: the top-level `include` and `fields` configure the reads.

## Overriding the write status

`Endpoint.create` answers `201 Created` and `Endpoint.update` `200 OK` — the spec's recommendation for a creation that returns the created resource, and the status `HttpApi` gives any success schema carrying a body. Some apis answer their whole write surface with 200, or accept a write for later application and answer `202`.

Pass `status` to say so. It defaults to today's 201 / 200 — including when `success` is given, which is otherwise re-stamped with the constructor's own — so existing endpoints are unchanged; only the status moves. This is the `status` `Endpoint.delete` already carries, on the write endpoints.

```ts
// POST /articles → 200, the created document
Endpoint.create(Article, { status: 200 });

// PATCH /articles/:id → 202, an update accepted but not yet applied
Endpoint.update(Article, { status: 202, error: [ArticleNotFound] });
```

The same option is available per-endpoint when generating a whole group:

```ts
const articles = Group.resource(Article, {
  endpoints: { create: { status: 200 }, update: { status: 200 } },
});
```

## Asynchronous creation

A create that takes longer than a request should can be accepted now and finished later. The JSON:API [recommendation](https://jsonapi.org/recommendations/#asynchronous-processing) is a 202 that names a job, and a job that answers `303 See Other` once the resource exists. Declare the job with `Resource.job`, then pass it to the create, and the created resource to the job's `get`:

```ts
const Export = Resource.make("exports", { attributes: { format: Schema.String } });
// adds the read-only `status`, `createdAt` and `finishedAt`
const ExportJob = Resource.job("export-jobs", { attributes: { progress: Schema.Finite } });

const exports = Group.make(
  Export,
  Endpoint.create(Export, { async: ExportJob }),
  Endpoint.get(Export),
);
const exportJobs = Group.make(ExportJob, Endpoint.get(ExportJob, { completion: Export }));
```

| Request | Handler returns | Answer |
| --- | --- | --- |
| `POST /exports` | `Handlers.data(created)` | 201, the export: it was quick after all |
| `POST /exports` | `Handlers.accepted(job, { retryAfter: "2 seconds" })` | 202, the job, `Content-Location: /export-jobs/7`, `Retry-After: 2` |
| `GET /export-jobs/7` | `Handlers.pending(job, { retryAfter: "2 seconds" })` | 200, the job, `Retry-After: 2` |
| `GET /export-jobs/7` | `Handlers.completed(Export, "1")` | 303, no body, `Location: /exports/1` |

A job that failed is answered with `Handlers.pending` too, its `status` being `failed`. Doing the work, and keeping the job where every server can read it, is the application's: a queue, a table, a workflow engine. The [blog example](../examples/blog) runs its export on a forked fiber, which is lost with the process.

- [`Client.awaitCompletion`](client.md#waiting-for-an-asynchronous-create) runs the create and waits for the resource.
- The 200 of the job's `get` admits the export's document as well as the job's, since a client that follows the 303 (`fetch` does) sees that document as the answer.
- An atomic operation has to finish with its request, so `Group.operations` leaves an `async` create out.
- `Endpoint.resource` and `Group.resource` don't take `async` or `completion`: build these endpoints with `Endpoint.create` and `Endpoint.get`.
- `ResourceService.layer` answers an `async` create from the service, so with a 201. To accept one, or to serve a `get` with a `completion`, implement the endpoint in its `handlers` option.
- A browser hides `Content-Location` and `Retry-After` from a cross-origin client unless the server lists them in `Access-Control-Expose-Headers`.

## Overriding the payload media type

Every body the package declares is `application/vnd.api+json`, request bodies included — and the router matches an incoming `Content-Type` against that registration, answering **415** on a mismatch. That is right for an api that owns its URLs and negotiates §6 itself.

It is wrong for an api whose **host** negotiates instead. Such a host enforces §6 at its own seam — `Middleware.negotiate` is exactly that, reused outside the constructors — and then hands the router a request relabelled `application/json`, because that is what the rest of its URL space speaks. The request the host just admitted would then be 415'd by the router before any handler sees it.

Pass `payloadMediaType` to register the request body under the label the host actually dispatches. It defaults to `application/vnd.api+json`, so existing endpoints are unchanged; the payload schema, the **response** media type, path, params, errors and middleware all stay as they were. Pair it with [`Middleware.layerHostNegotiated`](handlers.md), or the package's own §5 check will reject what the host admitted:

```ts
// POST /articles with Content-Type: application/json — the label the host dispatches
Endpoint.create(Article, { payload: Article.createInput, payloadMediaType: "application/json" });

// …the response is still application/vnd.api+json
```

The same option is available per-endpoint when generating a whole group:

```ts
const articles = Group.resource(Article, {
  endpoints: {
    create: { payload: Article.createInput, payloadMediaType: "application/json" },
    update: { payload: Article.updateInput, payloadMediaType: "application/json" },
  },
});
```

Reach for this only when something upstream genuinely enforces §6; on an api that owns its own URLs, the default is the correct — and spec-compliant — choice.

## Overriding the delete response

`Endpoint.delete` answers `204 No Content`, the spec's recommendation for a deletion with nothing further to say. Some apis do have something to say: a **soft delete** marks the row deleted, re-reads it, and returns the tombstone resource so an admin viewer can render what was removed.

Pass `success` to supply that response schema — it defaults to the 204, so existing endpoints are unchanged. The schema is served as `application/vnd.api+json` like every other body in the package, at 200 unless `status` says otherwise; the `:id` path param, errors and middleware are untouched.

```ts
// DELETE /articles/:id → 200, { data: { type: "articles", ... } }
Endpoint.delete(Article, { success: Article.document(), error: [ArticleNotFound] });

// …or an asynchronous deletion that has been accepted but not yet performed
Endpoint.delete(Article, { success: Article.document(), status: 202 });
```

The same option is available per-endpoint when generating a whole group:

```ts
const articles = Group.resource(Article, {
  endpoints: { delete: { success: Article.document() } },
});
```

## Several success responses

The spec lets a write choose its answer per request: a create with a client-generated id answers 201 with the document, or 204 when the server changed nothing else; an update answers 200 with the document or 204. Pass `success` a list of responses to declare more than one. Each entry is served exactly as given, so build it with `MediaType.asJsonApi(schema, status)` (or, data-last, `schema.pipe(MediaType.asJsonApi({ status }))`), or use `HttpApiSchema.NoContent` for the 204. `HttpApi` encodes the handler's value with the first entry it matches, so the handler picks the response by what it returns: `undefined` for the 204, a document for the 200.

```ts
Endpoint.update(Article, {
  success: [MediaType.asJsonApi(Article.document(), 200), HttpApiSchema.NoContent],
});
// .handle("update", ({ payload }) => changedOnlyWhatWasSent ? Effect.void : Effect.succeed({ data }))
```

`create`, `update`, `delete`, the relationship writes and `operations` all take the list.

## Overriding the read query

`Endpoint.list` composes its query schema from the `include` / `fields` / `sort` / `page` / `filter` options: a flat, bracket-keyed string record on the wire that decodes to the spec's **nested** shape (`page: { offset, limit }`, `filter: { … }`). That is the spec-compliant contract, and the default.

Some apis want a different one — a **flat** list input their operations layer consumes directly, with entity foreign keys and flags JSON:API has no query family for. Forcing such a flag through `filter` would put it on the wire as `filter[includeDeleted]`, which is not what those clients send.

Pass `query` to supply the whole schema. It defaults to today's composition, so existing endpoints are unchanged; the feature options are simply ignored once `query` is given, and the success document, path, errors and middleware stay as they were.

To add one parameter and keep the derived families, pass a function of the derived query instead. `Query.extend` declares the parameter on both sides of the flat / nested transformation, so the handler receives it decoded and the reserved-parameter check sees it as declared:

```ts
// GET /articles?sort=-title&include=author&includeDeleted=true
Endpoint.list(Article, {
  include: true,
  sort: true,
  query: (derived) =>
    Query.extend(derived, {
      includeDeleted: Schema.optionalKey(Schema.Literals(["true", "false"])),
    }),
});
```

Each added parameter's schema decodes from a string, and its name is a bare name that isn't one of the spec's families. `Query.schema(R, { parameters: { … } })` declares the same thing up front.

```ts
// GET /articles?page[offset]=20&page[limit]=10&sort=-createdAt&authorId=9&includeDeleted=true
// …decoded flat: { offset, limit, sort?, authorId?, includeDeleted? }
const ListArticles = Query.bracketPageKeys(
  Schema.Struct({
    ...Query.Page.offset({ maxLimit: 100 }),
    sort: Schema.optionalKey(Schema.String),
    authorId: Schema.optionalKey(Schema.String),
    includeDeleted: Schema.optionalKey(Schema.Literals(["true", "false"])),
  }),
);

Endpoint.list(Article, { query: ListArticles });
```

[`Query.bracketPageKeys`](query.md#bracketing-page-keys-on-a-query-struct-you-own) is what keeps the page cursor spec-canonical on the wire (`page[offset]` / `page[limit]`) while the handler still sees `{ offset, limit }` — but any schema works, bracketed or not.

`Endpoint.get` takes the same option, over the `include` / `fields` parameters it composes — for a single-resource fetch carrying a flag JSON:API has no family for, or an `?include=` grammar the api owns rather than derives:

```ts
Endpoint.get(Article, {
  query: Schema.Struct({
    include: Schema.optionalKey(Schema.String),
    includeDeleted: Schema.optionalKey(Schema.Literals(["true", "false"])),
  }),
});
```

Both are available per-endpoint when generating a whole group:

```ts
const articles = Group.resource(Article, {
  endpoints: { list: { query: ListArticles }, get: { query: GetArticle } },
});
```

Note that the package's own `?include=` needs no escape hatch for the **repeated-key** spelling: `?include=author&include=comments` and `?include=author,comments` denote the same set and both decode to it, so a client using either is served identically. Encoding always emits the comma form.

## Generating a whole group from a resource

Writing out every endpoint is explicit, but repetitive — a resource definition already knows its attributes, relationships and graph. `Group.resource` walks that definition and emits the entire group: the CRUD surface plus, for every relationship, the `related` and linkage endpoints appropriate to its kind, with `include` / `fields` / `sort` derived from the graph.

```ts
// CRUD + every relationship endpoint, fully typed — equivalent to spelling out
// get / list / create / update / delete and each relationship endpoint by hand:
const articles = Group.resource(Article, {
  error: [ArticleNotFound],
  page: Query.Page.Offset,
  // Per-endpoint config overrides the top-level defaults; the keys are the CRUD
  // operations, the values a boolean (emit / omit) or that endpoint's options.
  endpoints: {
    create: { error: [TitleTaken] },
    list: { filter: { author: Schema.optionalKey(Schema.String) } },
  },
});

// A read-only resource: just get + list, no relationship endpoints:
const people = Group.resource(Person, {
  endpoints: { create: false, update: false, delete: false },
  relationships: false,
});

// Per-relationship config: drop one relationship, re-error another:
const issues = Group.resource(Issue, {
  relationships: {
    comments: false, // omit this relationship's endpoints
    assignee: { error: [UserNotFound] }, // configure that relationship's endpoints
  },
  // `meta` may be a function, *extending* the resource's base meta rather than
  // replacing it:
  meta: (base) => Schema.Struct({ ...base.fields, total: Schema.Int }),
});
```

Defaults emit all five CRUD operations and every relationship's endpoints (but no `PATCH` for a [read-only to-one](resources.md#relationship-kinds)) with `include` / `fields` / `sort` enabled; `page` and `filter` stay opt-in (their semantics are application-defined), as do compound relationship documents (`relationshipInclude`) and their sparse fieldsets (`relationshipFields`), and `error` is applied to every generated endpoint. Every default is overridable, globally or per endpoint / relationship — see `Endpoint.ResourceOptions`.

The write options of the constructors carry over per generated endpoint. `create` takes `clientId` ([Client-generated ids](#client-generated-ids)), and each relationship takes an `update`, `add` and `remove` config with the options `updateRelationship` / `addRelationship` / `removeRelationship` take: `success`, `status`, `payloadMediaType`, `idempotency`, and on `update` / `add` the `include` / `fields` of a [compound write](#compound-documents-from-a-write). The generated endpoints' types follow each option.

```ts
Group.resource(Article, {
  endpoints: { create: { clientId: "optional" } },
  relationships: {
    author: { update: { success: HttpApiSchema.NoContent } }, // PATCH answers 204
    tags: {
      add: { success: Document.MetaDocument(Schema.Struct({ count: Schema.Int })) },
      remove: { idempotency: true },
    },
  },
});
```

The per-endpoint `query`, `success` and `payload` in `endpoints` are schemas that replace the derived default. The function of the derived default that the single constructors take ([`query`](#overriding-the-read-query), [`success`](#overriding-the-success-document)) is not offered there: the derived default depends on that same endpoint's `include` and `fields`, which TypeScript cannot read from the config object it is still inferring. To extend one endpoint's derived query or document, omit it from the group (`endpoints: { list: false }`) and add it back with its constructor:

```ts
const articles = Group.resource(Article, { endpoints: { list: false } }).add(
  Endpoint.list(Article, {
    include: true,
    query: (derived) =>
      Query.extend(derived, {
        includeDeleted: Schema.optionalKey(Schema.Literals(["true", "false"])),
      }),
  }),
);
```

For finer control — adding a heterogeneous `search`, dropping or replacing an individual endpoint — `Endpoint.resource` returns the same endpoints as a plain tuple to spread into `Group.make`:

```ts
const articles = Group.make(
  Article,
  ...Endpoint.resource(Article, { error: [ArticleNotFound] }),
  // …plus anything else this group should serve
  Endpoint.list(Article, {
    identifier: "search",
    path: "/articles/search",
    filter: { q: Schema.String },
  }),
);
```

## Relationship & related endpoints

The spec defines two URL families per relationship; both are first-class:

| Constructor | Method & path | Payload | Success |
| --- | --- | --- | --- |
| `Endpoint.related` | `GET /<type>/:id/<name>` | — | 200 — the related resource(s) themselves: a single-resource document (to-one) or a collection document with full query support (to-many) |
| `Endpoint.getRelationship` | `GET /<type>/:id/relationships/<name>` | — | 200 — a linkage document (`data` is identifiers, never full resources); with `include`, a compound one |
| `Endpoint.updateRelationship` | `PATCH /<type>/:id/relationships/<name>` | replacement linkage | 200 — the updated linkage |
| `Endpoint.addRelationship` | `POST /<type>/:id/relationships/<name>` | identifiers to add | 200 — the resulting linkage (to-many only) |
| `Endpoint.removeRelationship` | `DELETE /<type>/:id/relationships/<name>` | identifiers to remove | 204 (to-many only) |

The three relationship writes take `success`, `status`, `payloadMediaType` and `idempotency` like `Endpoint.create`. §Updating Relationships lets a server answer 200 with the updated linkage or with a top-level `meta` alone, 202, or 204, and each can be declared. A `POST` that appends one member to a large to-many relationship doesn't have to read the whole linkage back:

```ts
Endpoint.addRelationship(Article, "comments", { success: HttpApiSchema.NoContent }); // 204
Endpoint.addRelationship(Article, "comments", {
  success: Document.MetaDocument(Schema.Struct({ count: Schema.Int })), // 200, { meta }
});
Endpoint.removeRelationship(Article, "comments", {
  success: Document.MetaDocument(),
  status: 202, // accepted, processed later
});
```

`updateRelationship` and `addRelationship` answer with the linkage, so they take `include` and `fields` as `getRelationship` does: `POST /articles/1/relationships/comments?include=comments.author` answers with the resulting linkage and the comments and their authors in `included`. The paths are rooted at the relationship, and neither option declares a query until `include` is on:

```ts
Endpoint.addRelationship(Article, "comments", { include: true, fields: true });
```

Payload and success schemas follow the relationship's kind:

```ts
// `author` is Relationship.one(() => Person, { writable: true }):
Endpoint.updateRelationship(Article, "author");
// PATCH payload: { data: PersonIdentifier }          — null doesn't decode (required relationship)

// `editor` is Relationship.optional(() => Person, { writable: true }):
Endpoint.updateRelationship(Article, "editor");
// PATCH payload: { data: PersonIdentifier | null }   — null clears the relationship

// `comments` is Relationship.paginated(() => Comment):
Endpoint.related(Article, "comments", { page: Query.Page.Offset, include: true });
// GET /articles/:id/comments?page[offset]=0&page[limit]=10&include=author
// → a paginated collection document of full Comment resources

Endpoint.addRelationship(Article, "comments");
// POST payload: { data: CommentIdentifier[] }

// to-many constructors only accept to-many relationship names:
Endpoint.addRelationship(Article, "author"); // ✗ compile error
```

Handlers return linkage documents with `Handlers.linkage`, and build the relationship URLs with `Handlers.relationshipLink` / `Handlers.relatedLink` / `Handlers.paginatedRelationship`:

```ts
.handle("commentsRelationship", ({ params, query }) =>
  loadComments(params.id, query.page).pipe(Effect.map((comments) =>
    Handlers.linkage(comments.map((c) => Comment.ref(c.id)), {
      self: Handlers.relationshipLink("articles", params.id, "comments"),
      related: Handlers.relatedLink("articles", params.id, "comments")
    })
  )))
```

`Handlers.paginatedRelationship(type, id, name)` builds a `Relationship.paginated` relationship object: `{ links: { self, related } }` with `self` = `/<type>/<id>/relationships/<name>` and `related` = `/<type>/<id>/<name>`. A relationship `self` link promises that the server answers it, so write it only when the API declares that relationship endpoint (`Endpoint.getRelationship`). The `self` option controls it: omitted, it is the default path above; a string replaces it verbatim and is not validated (the empty string included); `false` leaves it out, and the value's type then has no `self`. `related` is always written, and always as the default `/<type>/<id>/<name>`: the option never changes it, so a custom `self` under another prefix, as in the `/v2` example below, still pairs with an unprefixed `related`. The option touches only the relationship object: the relationship endpoint's own `first`/`next`/`prev`/`last` links come from its handler's `Handlers.offsetPaginationLinks` (or sibling) call, from the path that handler serves.

```ts
Handlers.paginatedRelationship("articles", id, "comments");
// → { links: { self: "/articles/1/relationships/comments", related: "/articles/1/comments" } }
Handlers.paginatedRelationship("articles", id, "comments", { self: false });
// → { links: { related: "/articles/1/comments" } } — no relationship endpoint declared
Handlers.paginatedRelationship("articles", id, "comments", {
  self: "/v2/articles/1/relationships/comments",
});
// → { links: { self: "/v2/articles/1/relationships/comments", related: "/articles/1/comments" } }
```

### Compound relationship documents

A relationship document may be a compound document ([§Inclusion of Related Resources](https://jsonapi.org/format/1.1/#fetching-includes)): `GET /articles/1/relationships/comments?include=comments.author` answers the comment identifiers as `data`, and the comments and their authors in `included`. Pass `getRelationship` an `include` option, shaped as the other read endpoints' is. The paths are the **parent's**, rooted at the relationship, so each one's first segment is the relationship's name:

- `include: true` legalises the parent's include paths that start with the relationship, to a depth of 2 from the parent (`comments`, `comments.author`);
- `{ depth }` bounds that derivation, counted from the parent (`1` is the relationship alone), and `{ paths }` is an explicit allow-list whose every path must be rooted at the relationship;
- an `Include.Surface` over the parent whose paths are all rooted at the relationship (`Include.make(Article, { comments: Include.nested(Comment, { author: Person }) })`) also derives the `included` union.

Any other path is a 400 naming the legal ones, and a path outside the relationship is a compile error. The success document gains an optional `included` admitting every resource the legal paths reach; without `include` it has none, as before. `Handlers.linkage` takes the members as `included`: it deduplicates them among themselves but not against the identifiers (an identifier is not a resource object, so `comments:5` in both is no duplicate), and checks full linkage from the identifiers themselves. `Assemble.relationship`'s `included` reaches the wire the same way.

**Paginated relationships.** A `paginated` relationship is never an include path of its parent, but on its own relationship endpoint its linkage _is_ the primary data, so its paths are derived as if it were a `many` (`Endpoint.RelationshipIncludeBase`): its name and the paths rooted at it, under `true`, `{ depth }` and `{ paths }` alike, with the `included` union and the `fields[TYPE]` types to match. A `paginated` relationship further along a path is still never crossed. With `page`, the identifiers are one page, and `?include=comments` means the comments **on that page** (and, for `comments.author`, their authors) — not the whole relationship: full linkage is checked from the identifiers, so a comment another page names fails it. Hand `Assemble.relationship` a parent whose `relationships[key]` carries that page (`{ data: pageIds }`), since a paginated relationship object has no `data`. A declared `Include.Surface` cannot name a `paginated` relationship, so it is the one form that does not apply.

```ts
// `comments` is Relationship.paginated(() => Comment)
Endpoint.getRelationship(Article, "comments", { page: Query.Page.Offset, include: true });
// GET /articles/1/relationships/comments?include=comments.author&page[limit]=10

.handle("commentsRelationship", ({ params, query }) => {
  const page = loadCommentPage(params.id, query.page); // this page's comments
  return Effect.succeed(
    Handlers.linkage(page.map((comment) => Comment.ref(comment.id)), {
      // the page's comments, and their authors for `comments.author`
      included: query.include === undefined ? undefined : withAuthors(page, query.include),
    }),
  );
})
```

Pass `fields: true` beside `include` for sparse fieldsets on those members ([§Sparse Fieldsets](https://jsonapi.org/format/1.1/#fetching-sparse-fieldsets) "applies to any endpoint that responds with resources as primary or included data"). The primary data is resource identifiers, which have no fields, so `fields[<target type>]` narrows only the `included` members of that type, and the types `fields[TYPE]` can name are exactly those the legal include paths reach (`Endpoint.RelationshipFieldsetTypes`): under `include: true` on `comments`, `fields[comments]` and `fields[people]`. The parent's own type is not among them (unless a path reaches it), since the document carries no resource object of it, so `fields[articles]` is a 400 like any other undeclared type; without `include` nothing can be included and no type is declared. Those members then admit any subset of their fields, as on the resource endpoints ([sparse fieldsets and the default document](handlers.md#sparse-fieldsets-and-the-default-document)), so the handler projects with `onResource: Handlers.project(query.fields)`, which leaves the identifiers alone, and `Assemble.relationship` takes the request's fieldsets as `fields`. The query is built with `Query.schema`'s `fields` allow-list form — `fields: ["comments", "people"]` declares those types alone — since it is the parent's query but not the parent's document.

```ts
Endpoint.getRelationship(Article, "tags", { include: true, fields: true });
// GET /articles/:id/relationships/tags?include=tags&fields[tags]=name

.handle("tagsRelationship", ({ params, query }) =>
  loadArticle(params.id).pipe(Effect.map((article) => {
    const tags = article.relationships?.tags.data ?? [];
    return Handlers.linkage(tags, {
      // `undefined` without `?include=` (no `included` member)
      included: query.include === undefined ? undefined : loadTags(tags),
      // narrows the `included` tags; projecting an identifier is a no-op
      onResource: Handlers.project(query.fields),
      self: Handlers.relationshipLink("articles", article.id, "tags"),
    });
  })))
```

The relationship endpoints `Endpoint.resource` / `Group.resource` generate leave `include` off unless asked. `relationshipInclude` sets it for all of them — `true` or a `{ depth }` bound, each relationship's paths rooted at it — and a relationship's own `relationshipInclude` overrides that, taking any of the forms above (a `{ paths }` allow-list or a declared surface names one relationship's paths, so those are per-relationship only). It is separate from the top-level `include`, which governs `get`, `list` and the `related` endpoints. On a `paginated` relationship it legalises that relationship's paths as on a `many` ([above](#compound-relationship-documents)).

`relationshipFields` is their `fields: true` the same way, pairing with `relationshipInclude` as `fields` pairs with `include`: `true` at the top level for every generated `getRelationship`, a relationship's own `relationshipFields` overriding it. Each endpoint then declares `fields[TYPE]` for the types its own include paths reach, and its handler's `included` members admit any subset of their fields, so it answers with `onResource: Handlers.project(query.fields)`; an endpoint without include paths declares none. It is off by default and independent of the top-level `fields`, which governs `get`, `list` and the `related` endpoints.

```ts
const articles = Group.resource(Article, {
  relationshipInclude: true, // every getRelationship endpoint: ?include=<name>…
  relationshipFields: true, // …&fields[TYPE]=… for each type those paths reach
  relationships: {
    comments: { relationshipInclude: { paths: ["comments.author"] } }, // this one: exactly these
    tags: { relationshipInclude: false }, // this one: off
    author: { relationshipFields: false }, // this one: ?include= but no fieldsets
  },
});
```

## Custom actions

An operation that isn't CRUD, such as publishing an article or importing a batch, is `Endpoint.action` for one resource and `Endpoint.collectionAction` for the collection. Both carry the same conventions as the other constructors: the JSON:API media type on both sides, content negotiation and the schema-error middleware, `errors` as error documents, `idempotency` and `profiles`.

```ts
Group.make(
  Article,
  // POST /articles/:id/publish → 200 with the article's document; params.id is an Article.Id
  Endpoint.action(Article, "publish", { error: [AlreadyPublished] }),
  // PUT /articles/:id/title with a payload of your own
  Endpoint.action(Article, "rename", {
    method: "PUT",
    path: "/articles/:id/title",
    payload: Schema.Struct({ title: Schema.String }),
  }),
  // POST /articles/import → 204
  Endpoint.collectionAction(Article, "import", {
    payload: ImportPayload,
    success: HttpApiSchema.NoContent,
  }),
);
```

`method` defaults to `POST`. `success` defaults to the resource's `document()` and takes any schema or list of `Responses`, as a write does. `query` declares query parameters.

A group `Group.resource` generates takes actions too, through `HttpApiGroup`'s own `add`, which appends them beside the generated endpoints:

```ts
const articles = Group.resource(Article, { error: [ArticleNotFound] }).add(
  Endpoint.action(Article, "publish", { error: [AlreadyPublished] }),
  Endpoint.collectionAction(Article, "reindex", { success: HttpApiSchema.NoContent }),
);
```

`ResourceService.layer` serves the operations the `Endpoint.*` CRUD and relationship constructors build over the service; implement the actions through its `handlers` option (see [Serving a group from a service](handlers.md#serving-a-group-from-a-service-resourceservice)).

## Heterogeneous endpoints (search, feeds)

`Endpoint.collection` builds collection endpoints whose `data` mixes several resource types, discriminated by their `type` tags — the natural fit for search results, feeds and timelines. A polymorphic collection has no single owning resource, so `identifier` (or the deprecated `name`) and `path` are required:

```ts
const search = Group.make(
  "search",
  // GET /search?filter[q]=bikeshed&include=author&page[offset]=0&page[limit]=10
  Endpoint.collection([Article, Person], {
    identifier: "search",
    path: "/search",
    filter: { q: Schema.String },
    include: true, // include paths span both resources' graphs
    fields: true, // ?fields[articles]= and ?fields[people]=
    page: Query.Page.Offset,
    meta: Schema.Struct({ total: Schema.Int }),
  }),
);

const Api = HttpApi.make("blog").add(articles).add(search);

// Handlers return mixed collections; clients discriminate on `type`:
for (const result of doc.data) {
  if (result.type === "articles") result.attributes.title; // Article
  else result.attributes.firstName; // Person
}
```

The `included` union spans every searched resource's non-`paginated` relationship targets (and, with `include` on, every resource a legal include path reaches), and query features (`fields[TYPE]`, `include`, `sort`) are derived across **all** of the resources in the union.

## Atomic operations

`Endpoint.operations` models the [atomic operations extension](https://jsonapi.org/ext/atomic/): one request carrying an ordered list of operations — creating, updating and deleting resources or their relationships — processed all-or-nothing:

```ts
const operations = Group.make(
  "operations",
  // POST /operations with an atomic:operations document
  Endpoint.operations([Article, Comment], { error: [OperationFailed] }),
);

const Api = HttpApi.make("blog").add(articles).add(operations);
```

### One operation per write (`Group.operations`)

Most apis want the atomic endpoint to accept exactly the writes their REST endpoints accept, one at a time. `Group.operations` derives it from the groups instead of a list of resources:

```ts
const articles = Group.resource(Article, {
  error: [ArticleNotFound],
  endpoints: { delete: { atomic: false } }, // served over REST only
});
const comments = Group.resource(Comment);

const Api = HttpApi.make("blog")
  .add(articles)
  .add(comments)
  .add(Group.operations([articles, comments])); // POST /operations
```

Each write endpoint, counted by the `Endpoint.*` constructor that built it (so a renamed or re-pathed one still counts), contributes one operation: `create` an `add` with the same `clientId`, `update` an `update`, `delete` a `remove`, and `updateRelationship` / `addRelationship` / `removeRelationship` the relationship's `update` / `add` / `remove`. The payload's operation union is derived at the type level too, and the endpoint declares the errors of every write it corresponds to besides its own `error`.

Leave a write out with `atomic: false`, on its constructor or in `Group.resource`'s config (`relationships: { tags: { remove: { atomic: false } } }`), and a whole resource by leaving its group out. `Endpoint.operations(resources)` stays for an atomic endpoint chosen by hand.

### The operations of a resource

Like everything else, the operations a resource supports are **derived** from its definition — `Atomic.operationsFor(Article)` exposes them as a named record of schemas:

| Derived operation | Wire form |
| --- | --- |
| `.add` | `{ op: "add", data: { type, lid?, attributes, relationships } }` — no `id` unless `clientId` opts in (a client-generated `data.id` is otherwise refused with 403, [below](#client-generated-ids-in-an-add)); writable `one` relationships required, read-only ones (to-one by default, `paginated`) excluded |
| `.update` | `{ op: "update", data: { type, id \| lid, attributes?, relationships? } }` — read-only relationships excluded |
| `.remove` | `{ op: "remove", ref: { type, id \| lid } }` |
| `.relationships.author.update` (per writable `one` relationship) | `{ op: "update", ref: { type, id \| lid, relationship }, data: ref }` — never null |
| `.relationships.editor.update` (per writable `optional` relationship) | `{ op: "update", ref: { type, id \| lid, relationship }, data: ref \| null }` |
| `.relationships.comments.add` / `.update` / `.remove` (per `many` / `paginated` relationship) | `{ op, ref: { type, id \| lid, relationship }, data: [refs] }` |

`paginated` relationships — which carry no inline linkage — are managed exactly this way: their membership is changed through relationship operations (or relationship endpoints), never inside a resource's `relationships` member.

Clients build requests with the typed operation constructors — note the lid refs (`Article.lidRef` / `Comment.lidRef`) linking operations within the same request:

```ts
const doc =
  yield *
  client.operations.operations({
    payload: Atomic.request(
      // 1. create an article; it has no id yet, so it declares a lid.
      //    `author` is a required (`one`) relationship, so it must be present.
      Atomic.add(Article, {
        lid: "a1",
        attributes: { title: "Atomic bikeshedding", body: "…", createdAt: new Date() },
        relationships: {
          author: { data: Person.ref("9") },
          tags: { data: [Tag.ref("1")] },
        },
      }),
      // 2. create a comment...
      Atomic.add(Comment, {
        lid: "c1",
        attributes: { body: "First!" },
        relationships: { author: { data: Person.ref("9") } },
      }),
      // 3. ...and link it into the new article's paginated comments relationship —
      //    both sides referenced by lid
      Atomic.addToRelationship(Article, { lid: "a1" }, "comments", [Comment.lidRef("c1")]),
      // 4. to-one relationship operations replace linkage (`one`: never null)
      Atomic.updateRelationship(Comment, "5", "author", Person.ref("9")),
    ),
  });

doc["atomic:results"]; // one result per operation, in order; `data` is typed Article | Comment
```

Handlers pattern-match over the decoded operation union — the `targetsResource` / `targetsRelationship` guards are curried, so they drop straight into Effect's `Match` module and narrow each case to fully typed `data` / `ref`; `Lid.make()` tracks the server-assigned ids of lid-created resources:

```ts
const OperationsLive = HttpApiBuilder.group(Api, "operations", (handlers) =>
  handlers.handle("operations", ({ payload }) =>
    Effect.gen(function*() {
      const lids = Lid.make()
      const entries = []
      for (const operation of payload["atomic:operations"]) {
        entries.push(yield* Match.value(operation).pipe(
          Match.when(Atomic.targetsRelationship(Article, "comments"), (op) => {
            // op.data is ReadonlyArray<comment ref>; op.op is "add" | "update" | "remove"
            return Effect.succeed(Atomic.emptyResult)
          }),
          Match.when(Atomic.targetsResource(Article), (op) =>
            Match.value(op).pipe(
              Match.when({ op: "add" }, (add) => Effect.gen(function*() {
                const id = Article.Id.make(newId())
                // lids → real ids; an unknown one fails with `UnknownLidError`
                const resolved = yield* Effect.fromResult(lids.resolveLinkage(Article, add.data.relationships))
                const author = yield* Effect.fromResult(lids.identifier(Person, add.data.relationships.author.data))
                const article = Article.make({
                  id,
                  attributes: add.data.attributes,
                  relationships: {
                    // `author` is required (`one`), so the operation always carries it
                    author: { data: author },
                    tags: resolved.tags ?? { data: [] },
                    // `comments` is paginated: new articles start with an empty collection
                    comments: Handlers.paginatedRelationship("articles", id, "comments")
                  }
                })
                if (add.data.lid !== undefined) lids.assign("articles", add.data.lid, article.id)
                return { data: article }
              })),
              Match.when({ op: "update" }, (update) => /* … */),
              Match.when({ op: "remove" }, (remove) => /* … */),
              Match.exhaustive
            )),
          // … one case per resource and relationship; Match.exhaustive proves
          //   every operation in the union is handled
          Match.exhaustive
        ))
      }
      return Atomic.results(entries)
    })))
```

The extension uses the JSON:API media type with an `ext` parameter. `Endpoint.operations` declares it as the endpoint's own, so the content-negotiation middleware accepts it on `/operations` and refuses it (415 / 406) everywhere else, with no option. `Endpoint.withExtensions(endpoint, uris)` (or `endpoint.pipe(Endpoint.withExtensions(uris))`) declares an extension on any other endpoint the same way; one you declare with [`Extension.make`](extensions.md) needs neither. A client that sends the `ext` parameter on every request (`Client.make(Api, { extensions: [Atomic.EXTENSION_URI] })`) needs the api to support it everywhere, so declare it api-wide too:

```ts
Layer.provide(Middleware.layerWith({ extensions: [Atomic.EXTENSION_URI] }));
```

### A 204 for operations that return no data

The extension lets a server answer `204 No Content` when no operation needs to return data. Pass `success: HttpApiSchema.NoContent` for an api whose operations never do, or a list of the results document, served under the atomic media type, and `HttpApiSchema.NoContent` for one that decides per request, its handler returning `undefined` for the 204. `operations` also takes `status` and `payloadMediaType`.

### Client-generated ids in an `add`

An `add` operation's `data` declares no `id`, as `createPayload`'s doesn't, so the default request document does not support client-generated ids. An `add` that sends one is refused rather than having its id dropped: `Middleware.SchemaErrors` answers the whole request with a 403 whose `source.pointer` is `/atomic:operations/N/data/id`, and the handler never runs, so no operation is performed (the extension answers a failed operation as the base specification does, and §Client-Generated IDs requires the 403). The decode stops at the first operation that fails, so that operation decides the answer: a malformed operation before it is a 400, one after it is not reached.

To support client ids, give the resource a `clientId` policy ([above](#client-generated-ids)), and its `add` follows it; or pass `Endpoint.operations` `clientId: "optional"` (or `"required"`), as `Endpoint.create` takes it, which applies to every resource. Every such `add` then decodes `data.id` with its resource's `Id` schema, the rest of the operation is unchanged (an undeclared attribute is still a 400), and the handler receives the id. Answering a duplicate with 409 (`ApiError.DuplicateId`) is the handler's to do:

```ts
Endpoint.operations([Article], { clientId: "optional", error: [ApiError.DuplicateId] });
```

`Atomic.AddOperation`, `Atomic.Operations` and `Atomic.RequestDocument` take the same option, for a request document built by hand.

Every endpoint automatically:

- serves and accepts **`application/vnd.api+json`**
- declares its errors as **JSON:API error documents** at the right status
- carries the **content-negotiation middleware** (415 on parameterised request media types, 406 on unacceptable `Accept` headers) and the **schema-error middleware** (malformed params/query/payloads become JSON:API 400 documents; a handler response that fails its own endpoint's schema stays a server defect — reported, and answered with the opaque JSON:API 500 `ServerErrors.SERVER_ERROR`) — and because they're real `HttpApiMiddleware` services, **the api won't build until you provide them**: forgetting is a compile error, not a runtime surprise
- rejects a **reserved query parameter** it does not process: JSON:API 1.1 reserves parameter names made only of the letters a-z for the specification, so `?unknown=1` (or `?foo[bar]=1` — the family's base name is what counts) is a 400 naming it in `source.parameter`, as is a parameter whose base name is not a legal member name (`?foo!=1`, `?page.limit=1`) or names an extension's parameter (`?ext:param=1`), neither of which follows the specification's naming conventions — except jQuery's `?_=` cache-buster, which the default allow-list admits — while an implementation-specific name, a legal member name carrying a character outside a-z (`?fooBar=1`, `?x-trace=1`), is ignored as before. Any all-lowercase name the endpoint's `query` schema declares is left to that schema. The specification's own families — `include`, `fields[TYPE]`, `sort`, `page` and `filter` — are a 400 too on an endpoint that doesn't declare them, or declares them with an empty vocabulary, under the specification's general rule for a parameter the server doesn't know how to process ([Query parameters](query.md)); see [Reserved query parameters](handlers.md#reserved-query-parameters) for the escape hatch for a host's own lowercase names
- documents itself in [**OpenAPI**](#the-openapi-document) (`OpenApi.fromApi(Api)`) with the JSON:API media type, status codes and bracket query parameters

## The OpenAPI document

`OpenApi.fromApi(Api)` gives a document a client generator or a reader can use as it is. Every schema the package derives is a component under one name, so `Article` appears once however many operations return it:

| Schema | Component |
| --- | --- |
| The resource, its identifier and its relationships | `Article`, `ArticleIdentifier`, `ArticleRelationships` |
| Write payloads | `ArticleCreatePayload`, `ArticleUpdatePayload` |
| Documents | `ArticleDocument`, `ArticleCollectionDocument`, `ArticleLinkageDocument` |
| With `fields: true` | `SparseArticle` and its documents |
| Any error | `ErrorDocument` |

The name comes from the resource type, singular and in PascalCase (`people` gives `Person`). Where that is wrong or taken, name it, or write the schemas inline with `false`:

```ts
const PullRequest = Resource.make("pulls", {
  description: "A proposed change to a repository.",
  attributes: { title: Schema.String },
  openApi: { name: "PullRequest" },
});
```

An operation's summary is derived too ("Fetch a pull request"). Every constructor takes `openApi` to replace it, or to add a description or a deprecation:

```ts
Endpoint.list(Article, {
  openApi: { summary: "Browse articles", description: "Newest first.", deprecated: true },
});
```

The generated relationship endpoints of `Group.resource` take it per operation: `relationships: { author: { openApi: { related: { summary: "…" } } } }`.

`include`, `sort` and `fields[TYPE]` are documented as comma-separated arrays that list the values the endpoint admits. `filter: true` documents one parameter per field and operator (`filter[wordCount][gt]`), plus the group form.

## Idempotent writes (`Idempotency-Key`)

A `POST` whose response is lost leaves the client unable to tell "it didn't happen" from "it happened and I didn't hear" — retrying duplicates, not retrying loses the write. `lid` does not help: it correlates resources **within** one request, and says nothing about whether the request already ran.

Opt an endpoint in and it accepts an `Idempotency-Key` request header:

```ts
const articles = Group.make(
  Article,
  Endpoint.create(Article, { idempotency: true }), // accepts a key
  Endpoint.update(Article, { idempotency: "required" }), // insists on one
);
// …or for a whole generated set:
const people = Group.resource(Person, { idempotency: true });
```

A retry carrying the same key gets the original response back **verbatim** — the same status, headers (a create's `Location` among them) and body, plus `Idempotency-Replayed: true` — instead of running again. The same key carrying a _different_ request is a `422`, never a silent replay; a retry arriving while the original is still in flight is a `409`. Both are JSON:API error documents sourced at the header.

This package stores nothing, so the application provides the `Idempotency.Store` service — the same division `Lid.make()` draws:

```ts
const ApiLive = Layer.mergeAll(ArticlesLive).pipe(
  Layer.provideMerge(Middleware.layer),
  Layer.provideMerge(Idempotency.layer()),
  Layer.provide(Layer.succeed(Idempotency.Store, { claim, complete, release })),
);
```

`Idempotency.layerMemory({ retention })` provides one that keeps records in memory, for tests and single-process deployments; it forgets a recorded response after `retention` (24 hours by default). Opting in attaches a real middleware service, so **the api won't build until the store is provided**.

For the atomic extension, one key covers the **whole request** — the extension's own unit of atomicity — and replays the whole `atomic:results` document, which is what makes a replayed `lid` resolve to the id it resolved to the first time.

JSON:API v1.1 specifies no idempotency mechanism. The header name and the three statuses are the [IETF draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)'s convention; the fingerprint, the replay rule, the key's scope and the retention contract are this package's, published as a profile URI (`Idempotency.PROFILE_URI`). An endpoint that opts in names that profile on the media type of its success responses (`Content-Type: application/vnd.api+json; profile="…"`), as JSON:API §6.1 requires of an applied profile; `jsonapi: Idempotency.jsonapi` in the body is optional on top.

## Applied profiles (`profiles`)

Every endpoint constructor takes `profiles`: the URIs of the [profiles](https://jsonapi.org/format/1.1/#profiles) its success responses apply. The endpoint declares its success media type with a `profile` parameter naming them, so the server sends `Content-Type: application/vnd.api+json; profile="…"` and the OpenAPI document shows the same media type:

```ts skip-type-checking
Endpoint.list(Issue, { filter: true, profiles: [Filter.PROFILE_URI] });
```

Naming a profile is a claim that the handler answers by its rules; the package doesn't check that. Error responses keep the plain media type.
