/**
 * The derived tools over a SQL-backed api, called through an in-memory MCP
 * client and compared with the same api over HTTP.
 */
import { layer } from "@effect/vitest";
import { SqliteClient } from "@effect/sql-sqlite-node";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { McpProtocol, McpTest } from "effect/ai";
import { HttpClientRequest, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it as test } from "vite-plus/test";
import * as ApiError from "./ApiError.js";
import * as CursorPagination from "./CursorPagination.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Handlers from "./Handlers.js";
import * as Idempotency from "./Idempotency.js";
import * as JsonApiConfig from "./JsonApiConfig.js";
import * as McpTools from "./McpTools.js";
import * as Middleware from "./Middleware.js";
import * as Pagination from "./Pagination.js";
import * as Query from "./Query.js";
import { layerPlatform } from "./Registry.js";
import * as Relationship from "./Relationship.js";
import * as Resource from "./Resource.js";
import * as ResourceService from "./ResourceService.js";
import * as SqlService from "./SqlService.js";
import { stringify } from "./internal/json.js";
import { MEDIA_TYPE } from "./internal/media.js";
import { definedMember, someMember } from "./internal/members.js";

const Person = Resource.make("people", {
  attributes: { name: Schema.String },
  description: "Someone who writes",
});
const Article = Resource.make("articles", {
  attributes: {
    title: Resource.attribute(Schema.String, { filter: true, sort: true }),
    rev: Schema.String,
  },
  relationships: { author: Relationship.optional(() => Person, { writable: true }) },
  version: { attribute: "rev" },
});

class NotFound extends ApiError.make<NotFound>()("NotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}
type Failure = NotFound | ApiError.DuplicateId | CursorPagination.InvalidCursor;

const Api = HttpApi.make("blog")
  .add(
    Group.resource(Article, {
      error: [NotFound, ApiError.DuplicateId, CursorPagination.InvalidCursor],
      filter: true,
      page: Pagination.cursor({ defaultSize: 2, maxSize: 3 }),
      idempotency: true,
      relationships: { author: { update: { idempotency: true } } },
      endpoints: { update: { preconditions: "optional" }, get: { conditional: true } },
    }).add(Endpoint.action(Article, "publish", { idempotency: true, error: [NotFound] })),
  )
  .add(
    Group.resource(Person, {
      error: [NotFound, ApiError.DuplicateId],
      page: Query.Page.Offset,
      endpoints: { create: false, update: false, delete: false },
    }),
  );

const database = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE people (id TEXT PRIMARY KEY, name TEXT NOT NULL)`;
    yield* sql`CREATE TABLE articles (id INTEGER PRIMARY KEY, title TEXT NOT NULL, rev TEXT NOT NULL, author TEXT)`;
    yield* sql`INSERT INTO people (id, name) VALUES ('p1', 'Dan'), ('p2', 'Ana')`;
    yield* sql`INSERT INTO articles (id, title, rev, author) VALUES
      ('1', 'Alpha', '1', 'p1'), ('2', 'Beta', '1', 'p2'), ('3', 'Hidden', '1', 'p1'),
      ('4', 'Delta', '1', NULL), ('5', 'Echo', '1', 'p1'), ('6', 'Fox', '1', 'p1')`;
  }),
).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

const notFound = (id: string): Failure => new NotFound({ id });
const conflict = (id: string) => new ApiError.DuplicateId({ id });

// Nobody may see the article called "Hidden".
const articles = ResourceService.authorize(
  Article,
  SqlService.make<typeof Article, Failure>(Article, {
    table: "articles",
    notFound,
    conflict,
    invalidCursor: (parameter) => new CursorPagination.InvalidCursor({ parameter }),
    relationships: { author: { column: "author" } },
  }),
  {
    read: {
      visible: (article) =>
        Effect.succeed(
          article.attributes.title === "Hidden" ? Option.none() : Option.some(article),
        ),
      hidden: notFound,
    },
  },
);
const people = SqlService.make<typeof Person, NotFound | ApiError.DuplicateId>(Person, {
  table: "people",
  notFound: (id) => new NotFound({ id }),
  conflict,
});

const ApiLive = Layer.unwrap(
  Effect.gen(function* () {
    const service = yield* articles;
    const writers = yield* people;
    const sql = yield* SqlClient.SqlClient;

    return HttpApiBuilder.layer(Api).pipe(
      Layer.provide(
        ResourceService.layer(Api, "articles", Article, service, {
          include: { people: ResourceService.includeTarget(writers) },
          handlers: (handlers) =>
            handlers.handle("publish", ({ params }) =>
              Effect.gen(function* () {
                yield* service.find(params.id, {});
                yield* sql`UPDATE articles SET title = title || '!' WHERE id = ${params.id}`.pipe(
                  Effect.orDie,
                );

                return Handlers.data(yield* service.find(params.id, {}));
              }).pipe(Effect.catchTag(["DuplicateId", "InvalidCursor"], Effect.die)),
            ),
        }),
      ),
      Layer.provide(ResourceService.layer(Api, "people", Person, writers)),
    );
  }),
).pipe(
  Layer.provide(Middleware.layer),
  Layer.provide(Idempotency.layer()),
  Layer.provide(Idempotency.layerMemory()),
  Layer.provide(layerPlatform),
  Layer.provide(JsonApiConfig.layer({ conditionalRequests: { validators: "version" } })),
);

const tools = McpTools.fromApi(Api, ApiLive, {
  include: { maxDepth: 1 },
  maxPageSize: 4,
  writes: {
    articles: ["create", "update", "delete", "updateAuthorRelationship", "publish"],
  },
  headers: Effect.succeed({ authorization: "Bearer caller" }),
  rollback: SqlService.rollback,
  templates: {
    articles: "https://example.com/articles/{id}",
    people: "https://example.com/people/{id}",
  },
});

const connect = McpTest.makeClient(tools.layer, { protocols: [McpProtocol.v2025_11_25] });

type Client = Effect.Success<typeof connect>;

const Structured = Schema.Struct({
  document: Schema.optionalKey(
    Schema.Struct({
      data: Schema.Json,
      included: Schema.optionalKey(Schema.Array(Schema.Json)),
    }),
  ),
  nextCursor: Schema.optionalKey(Schema.String),
  etag: Schema.optionalKey(Schema.String),
  replayed: Schema.optionalKey(Schema.Boolean),
  dryRun: Schema.optionalKey(Schema.Boolean),
  changes: Schema.optionalKey(Schema.Array(Schema.Json)),
});
const Ids = Schema.Array(Schema.Struct({ id: Schema.String }));

// Calls a tool and checks its answer against the output schema it advertised.
const call = (client: Client, name: string, args: Schema.JsonObject) =>
  Effect.gen(function* () {
    const { tools: listed } = yield* client.listTools();
    const tool = yield* Effect.fromOption(Array.findFirst(listed, (entry) => entry.name === name));
    const result = yield* client.callTool({ name, arguments: args });

    const ajv = new Ajv2020({ strict: false });
    const valid =
      result.isError === true || ajv.validate(tool.outputSchema ?? false, result.structuredContent);
    expect(valid, ajv.errorsText()).toBe(true);
    return result;
  });

const succeed = (client: Client, name: string, args: Schema.JsonObject) =>
  Effect.gen(function* () {
    const result = yield* call(client, name, args);
    expect(result.isError ?? false, stringify(result)).toBe(false);
    return yield* Schema.decodeUnknownEffect(Structured)(result.structuredContent);
  });

const idsOf = (result: typeof Structured.Type) =>
  Schema.decodeUnknownSync(Ids)(result.document?.data).map(({ id }) => id);

const titles = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  Effect.map(
    sql<{ readonly title: string }>`SELECT title FROM articles ORDER BY id`,
    Array.map(({ title }) => title),
  ),
);

const http = (path: string) =>
  Effect.gen(function* () {
    const app = yield* HttpRouter.toHttpEffect(ApiLive);
    const response = yield* app.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromClientRequest(
          HttpClientRequest.get(`http://localhost${path}`, { headers: { accept: MEDIA_TYPE } }),
        ),
      ),
    );

    return {
      status: response.status,
      body: yield* Effect.tryPromise({
        try: () => HttpServerResponse.toWeb(response).json(),
        catch: (cause) => new Cause.UnknownError(cause),
      }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json))),
      ),
    };
  });

const create = (title: string) => ({
  document: {
    data: {
      type: "articles",
      attributes: { title, rev: "1" },
      relationships: { author: { data: { type: "people", id: "p2" } } },
    },
  },
});

layer(database, { buildPerTest: true })("McpTools.fromApi", (it) => {
  it.effect("lists the same tools every time, with hints and scopes", () =>
    Effect.gen(function* () {
      const { tools: first } = yield* (yield* connect).listTools();
      const { tools: second } = yield* (yield* connect).listTools();
      expect(second).toEqual(first);
      expect(
        Record.fromIterableWith(first, ({ annotations, name }) => [
          name,
          `${annotations?.readOnlyHint} ${annotations?.destructiveHint} ${annotations?.idempotentHint} ${annotations?.openWorldHint}`,
        ]),
      ).toEqual({
        list_articles: "true false true false",
        list_people: "true false true false",
        get_resource: "true false true false",
        follow_relationship: "true false true false",
        create_articles: "false false true false",
        update_articles: "false true true false",
        delete_articles: "false true true false",
        update_author_relationship_articles: "false true true false",
        publish_articles: "false true true false",
      });
      expect(
        Record.map(tools.toolkit.tools, (tool) =>
          Context.getOrUndefined(tool.annotations, McpTools.Scopes),
        ),
      ).toMatchObject({
        list_articles: ["articles:read"],
        get_resource: ["articles:read", "people:read"],
        delete_articles: ["articles:write"],
      });
      expect(first.find(({ name }) => name === "list_people")?.description).toContain(
        "Someone who writes.",
      );
    }),
  );

  it.effect("pages a list by cursor, never past the cap", () =>
    Effect.gen(function* () {
      const client = yield* connect;
      const pages = yield* Stream.paginate(Option.none<string>(), (cursor) =>
        succeed(client, "list_articles", {
          pageSize: 2,
          sort: ["-title"],
          ...someMember("cursor", cursor),
        }).pipe(
          Effect.map((page) => [
            [idsOf(page)],
            Option.map(Option.fromUndefinedOr(page.nextCursor), Option.some),
          ]),
        ),
      ).pipe(Stream.runCollect);
      expect(pages.flat()).toEqual(["6", "5", "4", "2", "1"]);
      expect(pages.every((page) => page.length <= 2)).toBe(true);
      // The api pages by at most 3, the tools by at most 4.
      expect(idsOf(yield* succeed(client, "list_articles", {})).length).toBeLessThanOrEqual(4);
      const tooMany = yield* call(client, "list_articles", { pageSize: 5 });
      expect(tooMany.isError).toBe(true);
      const forged = yield* call(client, "list_articles", { cursor: "forged" });
      expect(forged.isError).toBe(true);
    }),
  );

  it.effect("filters by the declared operators", () =>
    Effect.gen(function* () {
      const client = yield* connect;
      const matched = yield* succeed(client, "list_articles", {
        filter: { title: { in: ["Alpha", "Echo", "Hidden"] } },
        pageSize: 3,
      });
      expect(idsOf(matched)).toEqual(["1", "5"]);
    }),
  );

  it.effect("includes only what the depth cap admits", () =>
    Effect.gen(function* () {
      const client = yield* connect;
      const read = yield* succeed(client, "get_resource", {
        type: "articles",
        id: "1",
        include: ["author"],
      });
      expect(read.document?.included).toMatchObject([{ type: "people", id: "p1" }]);
      const refused = yield* call(client, "get_resource", {
        type: "articles",
        id: "1",
        include: ["author.articles"],
      });
      expect(refused.isError).toBe(true);

      const shallow = McpTools.fromApi(Api, ApiLive);
      const { tools: listed } = yield* (yield* McpTest.makeClient(shallow.layer, {
        protocols: [McpProtocol.v2025_11_25],
      })).listTools();
      expect(listed.map(({ name }) => name)).toEqual([
        "list_articles",
        "list_people",
        "get_resource",
        "follow_relationship",
      ]);
      expect(listed.every(({ inputSchema }) => !stringify(inputSchema).includes('"include"'))).toBe(
        true,
      );
    }),
  );

  it.effect("hides from every tool what HTTP hides", () =>
    Effect.gen(function* () {
      const client = yield* connect;
      const listed = yield* http("/articles?page[size]=3&sort=title");
      const first = yield* succeed(client, "list_articles", { pageSize: 3, sort: ["title"] });
      expect(first.document?.data).toEqual(listed.body["data"]);

      const missing = yield* http("/articles/3");
      expect(missing.status).toBe(404);
      const hidden = [
        yield* call(client, "get_resource", { type: "articles", id: "3" }),
        yield* call(client, "follow_relationship", {
          type: "articles",
          id: "3",
          relationship: "author",
        }),
        yield* call(client, "delete_articles", { id: "3", idempotencyKey: "a" }),
        yield* call(client, "delete_articles", { id: "3", idempotencyKey: "b", dryRun: true }),
        yield* call(client, "publish_articles", { id: "3", idempotencyKey: "c", dryRun: true }),
      ];
      hidden.forEach((result) => {
        expect(result.isError, stringify(result)).toBe(true);
        expect(stringify(result)).toContain("404");
        expect(stringify(result)).not.toContain("Hidden");
      });
      expect(yield* titles).toContain("Hidden");
    }),
  );

  it.effect("answers a reused key with the first result and writes once", () =>
    Effect.gen(function* () {
      const client = yield* connect;
      const args = { ...create("Golf"), idempotencyKey: "k1" };
      const first = yield* succeed(client, "create_articles", args);
      const again = yield* succeed(client, "create_articles", args);
      expect(first.replayed).toBeUndefined();
      expect(again).toEqual({ ...first, replayed: true });
      expect((yield* titles).filter((title) => title === "Golf")).toHaveLength(1);
      const keyless = yield* call(client, "create_articles", create("Golf"));
      expect(keyless.isError).toBe(true);
    }),
  );

  it.effect("rehearses an update that the real call then makes", () =>
    Effect.gen(function* () {
      const client = yield* connect;
      const { etag } = yield* succeed(client, "get_resource", { type: "articles", id: "1" });
      const args = {
        id: "1",
        ...definedMember("ifMatch", etag),
        idempotencyKey: "u1",
        document: {
          data: { type: "articles", id: "1", attributes: { title: "Zulu", rev: "2" } },
        },
      };
      const before = yield* titles;
      const dry = yield* succeed(client, "update_articles", { ...args, dryRun: true });
      expect(yield* titles).toEqual(before);
      expect(dry.dryRun).toBe(true);
      expect(dry.changes).toEqual([
        { op: "replace", path: "/attributes/rev", value: "2" },
        { op: "replace", path: "/attributes/title", value: "Zulu" },
      ]);
      const real = yield* succeed(client, "update_articles", args);
      expect(real.replayed).toBeUndefined();
      expect(real.document).toEqual(dry.document);
      expect(yield* titles).toContain("Zulu");
      const stale = yield* call(client, "update_articles", { ...args, idempotencyKey: "u2" });
      expect(stringify(stale)).toContain("412");
    }),
  );

  it.effect("rehearses creates, deletes, relationship changes and actions", () =>
    Effect.gen(function* () {
      const client = yield* connect;
      const before = yield* titles;
      const created = yield* succeed(client, "create_articles", {
        ...create("Hotel"),
        idempotencyKey: "d1",
        dryRun: true,
      });
      expect(created.changes).toMatchObject([{ op: "replace", path: "" }]);
      const deleted = yield* succeed(client, "delete_articles", {
        id: "1",
        idempotencyKey: "d2",
        dryRun: true,
      });
      expect(deleted.changes).toEqual([{ op: "replace", path: "", value: null }]);
      const linked = yield* succeed(client, "update_author_relationship_articles", {
        id: "1",
        document: { data: { type: "people", id: "p2" } },
        idempotencyKey: "d3",
        dryRun: true,
      });
      expect(linked.changes).toEqual([
        { op: "replace", path: "/relationships/author/data/id", value: "p2" },
      ]);
      const published = yield* succeed(client, "publish_articles", {
        id: "1",
        idempotencyKey: "d4",
        dryRun: true,
      });
      expect(published.changes).toEqual([
        { op: "replace", path: "/attributes/title", value: "Alpha!" },
      ]);
      expect(yield* titles).toEqual(before);
    }),
  );

  it.effect("writes a text block of identifiers alone", () =>
    Effect.gen(function* () {
      const client = yield* connect;
      const { content } = yield* call(client, "get_resource", { type: "articles", id: "1" });
      expect(content).toEqual([{ type: "text", text: "articles/1." }]);
    }),
  );

  it.effect("serves canonical urls as resource templates", () =>
    Effect.gen(function* () {
      const client = yield* connect;
      const { resourceTemplates } = yield* client.listResourceTemplates();
      expect(resourceTemplates.map(({ uriTemplate }) => uriTemplate)).toEqual([
        "https://example.com/articles/{id}",
        "https://example.com/people/{id}",
      ]);
      const { contents } = yield* client.readResource({ uri: "https://example.com/articles/1" });
      expect(contents).toMatchObject([
        { uri: "https://example.com/articles/1", mimeType: MEDIA_TYPE },
      ]);
      expect(stringify(contents)).toContain("Alpha");
      yield* Effect.flip(client.readResource({ uri: "https://example.com/articles/3" }));
    }),
  );

  it.effect("gives one list tool over every type on request", () =>
    Effect.gen(function* () {
      const combined = McpTools.fromApi(Api, ApiLive, { list: "combined", maxPageSize: 1 });
      const client = yield* McpTest.makeClient(combined.layer, {
        protocols: [McpProtocol.v2025_11_25],
      });
      const first = yield* succeed(client, "list_resources", { type: "people" });
      expect(idsOf(first)).toEqual(["p1"]);
      const second = yield* succeed(client, "list_resources", {
        type: "people",
        cursor: first.nextCursor ?? "",
      });
      expect(idsOf(second)).toEqual(["p2"]);
    }),
  );
});

describe("McpTools.fromApi declarations", () => {
  test("refuses names the api doesn't have", () => {
    expect(() =>
      McpTools.fromApi(Api, Layer.empty, {
        templates: { article: "https://example.com/articles/{id}" },
      }),
    ).toThrow(/no endpoint gets "article"/);
    expect(() =>
      McpTools.fromApi(Api, Layer.empty, { templates: { articles: "https://example.com/" } }),
    ).toThrow(/must contain `{id}` once/);
    expect(() => McpTools.fromApi(Api, Layer.empty, { maxPageSize: 0 })).toThrow(
      /must be a positive integer/,
    );
  });

  test("refuses a write its tool could not key", () => {
    const Keyless = HttpApi.make("blog").add(Group.resource(Person));
    expect(() =>
      McpTools.fromApi(Keyless, Layer.empty, {
        writes: { people: ["create"] },
        headers: Effect.succeed({}),
      }),
    ).toThrow(/must declare `idempotency`/);
    expect(() => McpTools.fromApi(Api, Layer.empty, { writes: { articles: ["create"] } })).toThrow(
      /needs `headers`/,
    );
  });
});
