import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import { it, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import type * as Scope from "effect/Scope";
import * as DateTime from "effect/DateTime";
import { assert, describe, expect, expectTypeOf, onTestFinished } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import type { HttpApiGroup } from "effect/http-api";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiSchema,
  HttpApiTest,
} from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Document from "./Document.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Handlers from "./Handlers.js";
import { layerPlatform } from "./Registry.js";
import * as Middleware from "./Middleware.js";
import * as Query from "./Query.js";
import * as Relationship from "./Relationship.js";
import { make as Resource } from "./Resource.js";
import { MEDIA_TYPE } from "./internal/media.js";
import { definedMember } from "./internal/members.js";
import { erase } from "./internal/erasedGroup.js";
import { parse, stringify } from "./internal/json.js";

// An endpoint holds its schemas as `Schema.Top`; `Schema.decodeSync` fails at
// runtime on one that needs services, so a schema is all there is to check.
const isCodec = (schema: unknown): schema is Schema.Codec<unknown, unknown> =>
  Schema.isSchema(schema);

const at = (input: string | number): Date => DateTime.toDateUtc(DateTime.makeUnsafe(input));

// Record/array reads under `noUncheckedIndexedAccess`: fail loudly when the
// fixture is missing the member, instead of asserting on `undefined`.
const named = <A>(record: Readonly<Record<string, A>>, key: string): A => {
  const value = record[key];
  assert(value !== undefined, `expected endpoint "${key}"`);
  return value;
};
const headOf = <A>(xs: ReadonlyArray<A>): A => {
  const first = xs[0];
  assert(first !== undefined, "expected a non-empty array");
  return first;
};

/**
 * Drops every `undefined` member of a payload's `attributes`. In-process — and
 * over codec transports that preserve it — an explicit `undefined` is accepted
 * for an optional attribute, but the resource's own schema takes the key
 * absent, and under `exactOptionalPropertyTypes` the two spell differently.
 */
function definedAttributes<A extends Record<string, unknown>>(
  attributes: A,
): { readonly [K in keyof A]: Exclude<A[K], undefined> };
// Erased: the overload names the members the filter keeps.
function definedAttributes<V>(
  attributes: Record.ReadonlyRecord<string, V>,
): Record.ReadonlyRecord<string, Exclude<V, undefined>> {
  return Record.filter(attributes, Predicate.isNotUndefined);
}

/**
 * Applies a PATCH's `attributes` over the current ones. An absent member —
 * or, in-process, an explicit `undefined` — leaves the current value; a plain
 * spread would type the result as possibly-`undefined`.
 */
const patchAttributes = <A extends Record<string, unknown>>(
  current: A,
  patch?: Schema.Struct<{ readonly [K in keyof A]: Schema.optional<Schema.Schema<A[K]>> }>["Type"],
): A => ({ ...current, ...definedAttributes(patch ?? {}) });

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const Person = Resource("people", {
  attributes: {
    firstName: Schema.NonEmptyString,
    lastName: Schema.NonEmptyString,
  },
});

const Comment = Resource("comments", {
  attributes: { body: Schema.NonEmptyString },
  relationships: { author: Relationship.one(() => Person, { writable: true }) },
});

const Article = Resource("articles", {
  attributes: {
    title: Schema.NonEmptyString,
    body: Schema.String,
    createdAt: Schema.DateFromString,
  },
  relationships: {
    author: Relationship.optional(() => Person, { writable: true }),
    comments: Relationship.many(() => Comment),
  },
});

// A resource with a paginated relationship, for the related/relationship
// endpoint tests.
const Publisher = Resource("publishers", {
  attributes: { name: Schema.NonEmptyString },
  relationships: {
    catalog: Relationship.paginated(() => Article),
  },
});

class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
  status: 404,
  code: "not_found",
  title: "Resource not found",
  fields: { id: Schema.String },
  detail: (entry) => `Article ${entry.id} not found`,
}) {}

// ---------------------------------------------------------------------------
// Endpoints / group / api
// ---------------------------------------------------------------------------

const fetchArticle = Endpoint.get(Article, {
  include: true,
  fields: true,
  error: [ArticleNotFound],
});

const listArticles = Endpoint.list(Article, {
  sort: true,
  page: Query.Page.Offset,
  filter: { author: Schema.String },
  meta: Schema.Struct({ total: Schema.Int }),
});

const createArticle = Endpoint.create(Article);

const updateArticle = Endpoint.update(Article, { error: [ArticleNotFound] });

const deleteArticle = Endpoint.delete(Article, { error: [ArticleNotFound] });

// Relationship & related endpoints
const relatedAuthor = Endpoint.related(Article, "author", { error: [ArticleNotFound] });

const relatedComments = Endpoint.related(Article, "comments", {
  page: Query.Page.Offset,
  error: [ArticleNotFound],
});

const getCommentsRelationship = Endpoint.getRelationship(Article, "comments", {
  error: [ArticleNotFound],
});

const updateAuthorRelationship = Endpoint.updateRelationship(Article, "author", {
  error: [ArticleNotFound],
});

const addCommentsRelationship = Endpoint.addRelationship(Article, "comments", {
  error: [ArticleNotFound],
});

const removeCommentsRelationship = Endpoint.removeRelationship(Article, "comments", {
  error: [ArticleNotFound],
});

const articles = Group.make(
  Article,
  fetchArticle,
  listArticles,
  createArticle,
  updateArticle,
  deleteArticle,
  relatedAuthor,
  relatedComments,
  getCommentsRelationship,
  updateAuthorRelationship,
  addCommentsRelationship,
  removeCommentsRelationship,
);

const Api = HttpApi.make("blog").add(articles);

// ---------------------------------------------------------------------------
// Sample data + handlers
// ---------------------------------------------------------------------------

const sampleArticle = Article.make({
  id: Article.Id.make("1"),
  attributes: {
    title: "Hello",
    body: "World",
    createdAt: at("2024-01-01T00:00:00.000Z"),
  },
  relationships: {
    author: { data: { type: "people", id: Person.Id.make("9") } },
    comments: { data: [{ type: "comments", id: Comment.Id.make("5") }] },
  },
});

const samplePerson = Person.make({
  id: Person.Id.make("9"),
  attributes: { firstName: "John", lastName: "Doe" },
});

const sampleCommentAuthor = { type: "people", id: Person.Id.make("9") } as const;

const sampleComment = Comment.make({
  id: Comment.Id.make("5"),
  attributes: { body: "Nice" },
  relationships: {
    author: { data: sampleCommentAuthor },
  },
});

const loadArticle = (id: string): Effect.Effect<typeof Article.Type, ArticleNotFound> =>
  id === "1" ? Effect.succeed(sampleArticle) : Effect.fail(new ArticleNotFound({ id }));

const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
  handlers
    .handle("get", ({ params, query }) =>
      loadArticle(params.id).pipe(
        Effect.map((article) => ({
          data: article,
          ...definedMember(
            "included",
            query.include?.includes("author") ? [samplePerson] : undefined,
          ),
        })),
      ),
    )
    .handle("list", ({ query }) =>
      Effect.succeed({
        data: query.page?.limit === 0 ? [] : [sampleArticle],
        meta: { total: 1 },
      }),
    )
    .handle("create", ({ payload }) =>
      Effect.succeed({
        data: Article.make({
          id: Article.Id.make("new-id"),
          attributes: payload.data.attributes,
          relationships: {
            author: payload.data.relationships?.author ?? { data: null },
            comments: payload.data.relationships?.comments ?? { data: [] },
          },
        }),
      }),
    )
    .handle("update", ({ params, payload }) =>
      loadArticle(params.id).pipe(
        Effect.map((article) => ({
          data: Article.make({
            ...article,
            attributes: patchAttributes(article.attributes, payload.data.attributes),
          }),
        })),
      ),
    )
    .handle("delete", ({ params }) => loadArticle(params.id).pipe(Effect.asVoid))
    // Related resource endpoints
    .handle("author", ({ params }) =>
      loadArticle(params.id).pipe(
        Effect.map((article) =>
          Handlers.data(article.relationships?.author.data == null ? null : samplePerson, {
            self: Handlers.relatedLink("articles", article.id, "author"),
          }),
        ),
      ),
    )
    .handle("comments", ({ params, query }) =>
      loadArticle(params.id).pipe(
        Effect.map((article) => {
          const all = (article.relationships?.comments.data ?? []).map(() => sampleComment);
          const offset = query.page?.offset ?? 0;
          const limit = query.page?.limit ?? all.length;
          return Handlers.collection(all.slice(offset, offset + limit), {
            self: Handlers.relatedLink("articles", article.id, "comments"),
          });
        }),
      ),
    )
    // Relationship (linkage) endpoints
    .handle("commentsRelationship", ({ params }) =>
      loadArticle(params.id).pipe(
        Effect.map((article) =>
          Handlers.linkage(article.relationships?.comments.data ?? [], {
            self: Handlers.relationshipLink("articles", article.id, "comments"),
            related: Handlers.relatedLink("articles", article.id, "comments"),
          }),
        ),
      ),
    )
    .handle("updateAuthorRelationship", ({ params, payload }) =>
      loadArticle(params.id).pipe(Effect.map(() => Handlers.linkage(payload.data))),
    )
    .handle("addCommentsRelationship", ({ params, payload }) =>
      loadArticle(params.id).pipe(
        Effect.map((article) =>
          Handlers.linkage([...(article.relationships?.comments.data ?? []), ...payload.data]),
        ),
      ),
    )
    .handle("removeCommentsRelationship", ({ params }) =>
      loadArticle(params.id).pipe(Effect.asVoid),
    ),
);

// The handlers these tests register answer with minimal documents,
// deliberately looser than each endpoint's declared success type, so their
// group is built over the erased api — keyed by an index signature, as the
// erased group's endpoint map is.
interface LooseHandlers {
  readonly [endpoint: string]: () => Effect.Effect<unknown, unknown>;
}

// A group layer over the erased api. The erased endpoint leaves its middleware
// untyped, so the layer names the middleware `serve` provides.
type LiveGroup = Layer.Layer<
  HttpApiGroup.Service<string, string>,
  never,
  Layer.Success<typeof Middleware.layer>
>;

const liveGroup = (api: HttpApi.Constraint, group: string, handlers: LooseHandlers): LiveGroup =>
  HttpApiBuilder.group(erase(api), group, (builder) => builder.handleAll(handlers));

// The web handler over one group of the erased api, the middleware and the
// registry's no-op platform provided.
const serve = (
  api: HttpApi.Constraint,
  live: LiveGroup,
  middleware: Layer.Layer<Layer.Success<typeof Middleware.layer>>,
) =>
  HttpRouter.toWebHandler(
    HttpApiBuilder.layer(erase(api)).pipe(
      Layer.provide(live),
      Layer.provide(middleware),
      Layer.provide(layerPlatform),
    ),
  );

const buildClient = HttpApiTest.groups(Api, ["articles"]);

const providedArticlesLive = Layer.provideMerge(
  ArticlesLive,
  Layer.merge(Middleware.layer, layerPlatform),
);
const withHandlers = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof providedArticlesLive> | Scope.Scope>,
): Effect.Effect<A, E, Layer.Success<typeof providedArticlesLive>> => Effect.scoped(effect);

// ---------------------------------------------------------------------------
// Endpoint shapes
// ---------------------------------------------------------------------------

describe("endpoint conventions", () => {
  it("derives conventional names, methods and paths", () => {
    expect(fetchArticle.identifier).toBe("get");
    expect(fetchArticle.method).toBe("GET");
    expect(fetchArticle.path).toBe("/articles/:id");

    expect(listArticles.identifier).toBe("list");
    expect(listArticles.method).toBe("GET");
    expect(listArticles.path).toBe("/articles");

    expect(createArticle.identifier).toBe("create");
    expect(createArticle.method).toBe("POST");
    expect(createArticle.path).toBe("/articles");

    expect(updateArticle.identifier).toBe("update");
    expect(updateArticle.method).toBe("PATCH");
    expect(updateArticle.path).toBe("/articles/:id");

    expect(deleteArticle.identifier).toBe("delete");
    expect(deleteArticle.method).toBe("DELETE");
    expect(deleteArticle.path).toBe("/articles/:id");
  });

  it("allows overriding name and path", () => {
    const search = Endpoint.list(Article, { name: "search", path: "/articles/search" });
    expect(search.identifier).toBe("search");
    expect(search.path).toBe("/articles/search");
  });

  it("attaches the JSON:API protocol middlewares to every endpoint", () => {
    Array.forEach(
      [fetchArticle, listArticles, createArticle, updateArticle, deleteArticle],
      (endpoint) => {
        const middlewareIds = [...endpoint.middlewares].map((key) => key.key);
        expect(middlewareIds).toContain("effect-jsonapi/ContentNegotiation");
        expect(middlewareIds).toContain("effect-jsonapi/SchemaErrors");
      },
    );
  });

  it("groups take the resource type as their identifier", () => {
    expect(articles.identifier).toBe("articles");
    expect(Record.keys(articles.endpoints)).toEqual([
      "get",
      "list",
      "create",
      "update",
      "delete",
      "author",
      "comments",
      "commentsRelationship",
      "updateAuthorRelationship",
      "addCommentsRelationship",
      "removeCommentsRelationship",
    ]);
  });

  it("groups can be named directly for heterogeneous endpoints", () => {
    const group = Group.make(
      "search",
      Endpoint.collection([Article, Person], { name: "search", path: "/search" }),
    );
    expect(group.identifier).toBe("search");
    expect(Record.keys(group.endpoints)).toEqual(["search"]);
  });
});

// ---------------------------------------------------------------------------
// Heterogeneous (collection) endpoints
// ---------------------------------------------------------------------------

describe("Endpoint.collection", () => {
  const searchEndpoint = Endpoint.collection([Article, Person], {
    name: "search",
    path: "/search",
    include: true,
    fields: true,
    filter: { q: Schema.String },
    page: Query.Page.Offset,
    meta: Schema.Struct({ total: Schema.Int }),
  });

  it("uses the given name/path with GET", () => {
    expect(searchEndpoint.identifier).toBe("search");
    expect(searchEndpoint.method).toBe("GET");
    expect(searchEndpoint.path).toBe("/search");
  });

  it("names other heterogeneous collections (e.g. feeds)", () => {
    const feed = Endpoint.collection([Article, Comment], { name: "feed", path: "/feed" });
    expect(feed.identifier).toBe("feed");
    expect(feed.path).toBe("/feed");
  });

  it("attaches the JSON:API protocol middlewares", () => {
    const middlewareIds = [...searchEndpoint.middlewares].map((key) => key.key);
    expect(middlewareIds).toContain("effect-jsonapi/ContentNegotiation");
    expect(middlewareIds).toContain("effect-jsonapi/SchemaErrors");
  });

  it("success document data is the union of the searched resources", () => {
    // the success schema decodes mixed collections, discriminated by type
    const successSchema = [...searchEndpoint.success][0];
    assert(isCodec(successSchema));
    const decoded = Schema.decodeSync(successSchema)({
      data: [
        {
          type: "articles",
          id: "1",
          attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
        },
        { type: "people", id: "9", attributes: { firstName: "John", lastName: "Doe" } },
      ],
      meta: { total: 2 },
    });
    expect(decoded).toMatchObject({ data: [{ type: "articles" }, { type: "people" }] });
  });

  it("rejects resources outside the searched union", () => {
    const successSchema = [...searchEndpoint.success][0];
    assert(isCodec(successSchema));
    expect(() =>
      Schema.decodeSync(successSchema)({
        data: [{ type: "comments", id: "5", attributes: { body: "Nice" } }],
        meta: { total: 1 },
      }),
    ).toThrow();
  });

  it("query spans both resources: fieldsets for each type, include across graphs", () => {
    const query = searchEndpoint.query;
    assert(isCodec(query));
    const decoded = Schema.decodeSync(query)({
      include: "author,comments.author",
      "fields[articles]": "title",
      "fields[people]": "firstName",
      "filter[q]": "bikeshed",
      "page[offset]": "0",
      "page[limit]": "10",
    });
    expect(decoded).toEqual({
      include: ["author", "comments.author"],
      fields: { articles: ["title"], people: ["firstName"] },
      filter: { q: "bikeshed" },
      page: { offset: 0, limit: 10 },
    });
  });
});

// ---------------------------------------------------------------------------
// Relationship & related endpoints
// ---------------------------------------------------------------------------

describe("relationship endpoint conventions", () => {
  it("related derives conventional names, methods and paths", () => {
    expect(relatedAuthor.identifier).toBe("author");
    expect(relatedAuthor.method).toBe("GET");
    expect(relatedAuthor.path).toBe("/articles/:id/author");

    expect(relatedComments.identifier).toBe("comments");
    expect(relatedComments.method).toBe("GET");
    expect(relatedComments.path).toBe("/articles/:id/comments");
  });

  it("relationship endpoints derive conventional names, methods and paths", () => {
    expect(getCommentsRelationship.identifier).toBe("commentsRelationship");
    expect(getCommentsRelationship.method).toBe("GET");
    expect(getCommentsRelationship.path).toBe("/articles/:id/relationships/comments");

    expect(updateAuthorRelationship.identifier).toBe("updateAuthorRelationship");
    expect(updateAuthorRelationship.method).toBe("PATCH");
    expect(updateAuthorRelationship.path).toBe("/articles/:id/relationships/author");

    expect(addCommentsRelationship.identifier).toBe("addCommentsRelationship");
    expect(addCommentsRelationship.method).toBe("POST");
    expect(addCommentsRelationship.path).toBe("/articles/:id/relationships/comments");

    expect(removeCommentsRelationship.identifier).toBe("removeCommentsRelationship");
    expect(removeCommentsRelationship.method).toBe("DELETE");
    expect(removeCommentsRelationship.path).toBe("/articles/:id/relationships/comments");
  });

  it("allows overriding name and path", () => {
    const custom = Endpoint.related(Article, "author", {
      name: "articleAuthor",
      path: "/articles/:id/writer",
    });
    expect(custom.identifier).toBe("articleAuthor");
    expect(custom.path).toBe("/articles/:id/writer");
  });

  it("attaches the JSON:API protocol middlewares", () => {
    Array.forEach(
      [
        relatedAuthor,
        relatedComments,
        getCommentsRelationship,
        updateAuthorRelationship,
        addCommentsRelationship,
        removeCommentsRelationship,
      ],
      (endpoint) => {
        const middlewareIds = [...endpoint.middlewares].map((key) => key.key);
        expect(middlewareIds).toContain("effect-jsonapi/ContentNegotiation");
        expect(middlewareIds).toContain("effect-jsonapi/SchemaErrors");
      },
    );
  });

  it("add/remove relationship endpoints only accept to-many relationship names", () => {
    // `comments` is to-many — fine.
    expect(() => Endpoint.addRelationship(Article, "comments")).not.toThrow();
    expect(() => Endpoint.removeRelationship(Article, "comments")).not.toThrow();
    // `author` (to-one) is a compile error for both: test/rejected-calls.types.ts.
  });

  it("relationship names must exist on the resource", () => {
    // Unknown names are compile errors (test/rejected-calls.types.ts) *and*
    // descriptive construction errors.
    expect(() =>
      // @ts-expect-error: deliberately ill-typed, to reach the construction-time check.
      Endpoint.related(Article, "publisher"),
    ).toThrow(/Unknown relationship "publisher"/);
    expect(() =>
      // @ts-expect-error: deliberately ill-typed, to reach the construction-time check.
      Endpoint.getRelationship(Article, "publisher"),
    ).toThrow(/Unknown relationship "publisher"/);
  });

  it("paginated relationships get related collection endpoints", () => {
    const catalog = Endpoint.related(Publisher, "catalog", { page: Query.Page.Offset });
    expect(catalog.identifier).toBe("catalog");
    expect(catalog.method).toBe("GET");
    expect(catalog.path).toBe("/publishers/:id/catalog");

    // ... and their linkage endpoint pages through identifiers.
    const catalogLinkage = Endpoint.getRelationship(Publisher, "catalog", {
      page: Query.Page.Offset,
    });
    expect(catalogLinkage.path).toBe("/publishers/:id/relationships/catalog");
  });
});

describe("relationship endpoint schemas", () => {
  it("getRelationship success is a linkage document (identifiers, not resources)", () => {
    const successSchema = [...getCommentsRelationship.success][0];
    assert(isCodec(successSchema));
    const decoded = Schema.decodeSync(successSchema)({
      data: [{ type: "comments", id: "5" }],
    });
    expect(decoded).toHaveProperty("data", [{ type: "comments", id: "5" }]);

    // Full resource objects are not linkage
    expect(() =>
      Schema.decodeSync(successSchema)(
        { data: [{ type: "comments", id: "5", attributes: { body: "Nice" } }] },
        { onExcessProperty: "error" },
      ),
    ).toThrow();
  });

  it("updateRelationship payload follows the relationship kind", () => {
    // `author` is optional → payload data may be null (clearing the relationship)
    const authorPayload = headOf([...updateAuthorRelationship.payload.values()]).schemas[0];
    assert(isCodec(authorPayload));
    const cleared = Schema.decodeSync(authorPayload)({
      data: null,
    });
    expect(cleared).toHaveProperty("data", null);

    // `one` relationships can't be cleared
    const updateCommentAuthor = Endpoint.updateRelationship(Comment, "author");
    const commentAuthorPayload = headOf([...updateCommentAuthor.payload.values()]).schemas[0];
    assert(isCodec(commentAuthorPayload));
    expect(() =>
      Schema.decodeSync(commentAuthorPayload)({
        data: null,
      }),
    ).toThrow();
    const replaced = Schema.decodeSync(commentAuthorPayload)({
      data: { type: "people", id: "9" },
    });
    expect(replaced).toHaveProperty(["data", "id"], "9");
  });

  it("addRelationship payload is an identifier array of the target type", () => {
    const payloadSchema = headOf([...addCommentsRelationship.payload.values()]).schemas[0];
    assert(isCodec(payloadSchema));
    const decoded = Schema.decodeSync(payloadSchema)({
      data: [{ type: "comments", id: "12" }],
    });
    expect(decoded).toHaveProperty(["data", 0, "id"], "12");

    // Wrong target type fails
    expect(() =>
      Schema.decodeSync(payloadSchema)({
        data: [{ type: "people", id: "9" }],
      }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Atomic operations endpoints
// ---------------------------------------------------------------------------

describe("Endpoint.operations", () => {
  const operationsEndpoint = Endpoint.operations([Article, Comment], {
    error: [ArticleNotFound],
  });

  it("uses conventional name/path with POST", () => {
    expect(operationsEndpoint.identifier).toBe("operations");
    expect(operationsEndpoint.method).toBe("POST");
    expect(operationsEndpoint.path).toBe("/operations");
  });

  it("allows overriding name and path", () => {
    const bulk = Endpoint.operations([Article], { name: "bulk", path: "/bulk" });
    expect(bulk.identifier).toBe("bulk");
    expect(bulk.path).toBe("/bulk");
  });

  it("attaches the JSON:API protocol middlewares", () => {
    const middlewareIds = [...operationsEndpoint.middlewares].map((key) => key.key);
    expect(middlewareIds).toContain("effect-jsonapi/ContentNegotiation");
    expect(middlewareIds).toContain("effect-jsonapi/SchemaErrors");
  });

  it("payload accepts operations across all of the given resources", () => {
    const payloadSchema = headOf([...operationsEndpoint.payload.values()]).schemas[0];
    assert(isCodec(payloadSchema));
    const decoded = Schema.decodeSync(payloadSchema)({
      "atomic:operations": [
        {
          op: "add",
          data: {
            // Article's relationships are `optional` / `many` here, so an add
            // operation with attributes only is legal
            type: "articles",
            attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
          },
        },
        // Comment's author is `one` (required), so its add operation must carry it
        {
          op: "add",
          data: {
            type: "comments",
            attributes: { body: "Nice" },
            relationships: { author: { data: { type: "people", id: "9" } } },
          },
        },
        { op: "remove", ref: { type: "comments", id: "5" } },
      ],
    });
    expect(decoded).toHaveProperty(["atomic:operations", "length"], 3);
  });

  it("rejects add operations missing required (`one`) relationships", () => {
    const payloadSchema = headOf([...operationsEndpoint.payload.values()]).schemas[0];
    assert(isCodec(payloadSchema));
    expect(() =>
      Schema.decodeSync(payloadSchema)({
        "atomic:operations": [
          { op: "add", data: { type: "comments", attributes: { body: "No author" } } },
        ],
      }),
    ).toThrow();
  });

  it("success documents results as the union of the given resources", () => {
    const successSchema = [...operationsEndpoint.success][0];
    assert(isCodec(successSchema));
    const decoded = Schema.decodeSync(successSchema)({
      "atomic:results": [
        {
          data: {
            type: "articles",
            id: "1",
            attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
          },
        },
        {},
      ],
    });
    expect(decoded).toHaveProperty(["atomic:results", 0, "data", "type"], "articles");
    expect(decoded).not.toHaveProperty(["atomic:results", 1, "data"]);
  });
});

// ---------------------------------------------------------------------------
// HTTP round-trips through the in-memory client
// ---------------------------------------------------------------------------

layer(providedArticlesLive, { buildPerTest: true })("HTTP round-trip via HttpApiTest", (it) => {
  it.effect("fetches a single resource document", () =>
    Effect.gen(function* () {
      const result = yield* withHandlers(
        Effect.gen(function* () {
          const client = yield* buildClient;
          return yield* client.articles.get({ params: { id: Article.Id.make("1") }, query: {} });
        }),
      );

      expect(result.data).toMatchObject({ type: "articles", id: "1" });
      // `data` is non-null now — the resource itself, no optional chaining needed
      expect(result.data.attributes.title).toBe("Hello");
      // The branded id type flows through the client
      expectTypeOf<typeof result.data.id>().toEqualTypeOf<typeof Article.Id.Type>();
      expect(result.data.attributes.createdAt).toBeInstanceOf(Date);
    }),
  );

  it.effect("serves compound documents when include is requested", () =>
    Effect.gen(function* () {
      const result = yield* withHandlers(
        Effect.gen(function* () {
          const client = yield* buildClient;
          return yield* client.articles.get({
            params: { id: Article.Id.make("1") },
            query: { include: ["author"] },
          });
        }),
      );

      expect(result.included).toHaveLength(1);
      expect(result.included?.[0]).toMatchObject({ type: "people", id: "9" });
    }),
  );

  it.effect("lists a collection document with typed query params", () =>
    Effect.gen(function* () {
      const result = yield* withHandlers(
        Effect.gen(function* () {
          const client = yield* buildClient;
          return yield* client.articles.list({
            query: {
              sort: [{ field: "createdAt", direction: "desc" }],
              page: { offset: 0, limit: 10 },
              filter: { author: "9" },
            },
          });
        }),
      );

      expect(result.data).toHaveLength(1);
      expect(result.meta?.total).toBe(1);
    }),
  );

  it.effect("creates a resource from a JSON:API payload (201)", () =>
    Effect.gen(function* () {
      const result = yield* withHandlers(
        Effect.gen(function* () {
          const client = yield* buildClient;
          return yield* client.articles.create({
            payload: {
              data: {
                type: "articles",
                lid: "temp-1",
                attributes: {
                  title: "New article",
                  body: "Contents",
                  createdAt: at("2024-06-01T00:00:00.000Z"),
                },
              },
            },
          });
        }),
      );

      expect(result.data).toMatchObject({ type: "articles", id: "new-id" });
      expect(result.data.attributes.title).toBe("New article");
    }),
  );

  it.effect("updates a resource with a partial attributes payload", () =>
    Effect.gen(function* () {
      const result = yield* withHandlers(
        Effect.gen(function* () {
          const client = yield* buildClient;
          return yield* client.articles.update({
            params: { id: Article.Id.make("1") },
            payload: {
              data: {
                type: "articles",
                id: Article.Id.make("1"),
                attributes: { title: "Updated title" },
              },
            },
          });
        }),
      );

      expect(result.data.attributes.title).toBe("Updated title");
      expect(result.data.attributes.body).toBe("World");
    }),
  );

  it.effect("deletes a resource (204, no content)", () =>
    Effect.gen(function* () {
      const result = yield* withHandlers(
        Effect.gen(function* () {
          const client = yield* buildClient;
          return yield* client.articles.delete({ params: { id: Article.Id.make("1") } });
        }),
      );
      expect(result).toBeUndefined();
    }),
  );

  it.effect("surfaces domain errors as typed tagged errors on the client", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        withHandlers(
          Effect.gen(function* () {
            const client = yield* buildClient;
            return yield* client.articles.get({
              params: { id: Article.Id.make("missing") },
              query: {},
            });
          }),
        ),
      );

      assert(Exit.isFailure(exit));
      const error = Cause.findErrorOption(exit.cause);
      assert(Option.isSome(error) && error.value instanceof ArticleNotFound);
      expect(error.value.id).toBe("missing");
    }),
  );

  it.effect("recovers from domain errors with catchTag", () =>
    Effect.gen(function* () {
      const recovered = yield* withHandlers(
        Effect.gen(function* () {
          const client = yield* buildClient;
          return yield* client.articles
            .get({ params: { id: Article.Id.make("missing") }, query: {} })
            .pipe(
              Effect.catchTag("ArticleNotFound", (error) =>
                Effect.succeed(`not found: ${error.id}`),
              ),
            );
        }),
      );

      expect(recovered).toBe("not found: missing");
    }),
  );

  it.effect("rejects unknown include paths with a 400 BadRequest", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        withHandlers(
          Effect.gen(function* () {
            const client = yield* buildClient;
            return yield* client.articles.get({
              params: { id: Article.Id.make("1") },
              // Bypass client-side validation to test the server's response
              // @ts-expect-error: `publisher` is not an include path of articles.
              query: { include: ["publisher"] },
            });
          }),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );

  it.effect("fetches related to-one resources (GET /articles/:id/author)", () =>
    Effect.gen(function* () {
      const result = yield* withHandlers(
        Effect.gen(function* () {
          const client = yield* buildClient;
          return yield* client.articles.author({ params: { id: Article.Id.make("1") }, query: {} });
        }),
      );

      expect(result.data).toMatchObject({ type: "people", id: "9" });
      expect(result.links?.self).toBe("/articles/1/author");
    }),
  );

  it.effect("fetches related to-many resources with pagination (GET /articles/:id/comments)", () =>
    Effect.gen(function* () {
      const result = yield* withHandlers(
        Effect.gen(function* () {
          const client = yield* buildClient;
          return yield* client.articles.comments({
            params: { id: Article.Id.make("1") },
            query: { page: { offset: 0, limit: 10 } },
          });
        }),
      );

      expect(result.data).toHaveLength(1);
      expect(result.data[0]).toMatchObject({ type: "comments", id: "5" });
      // Full resource objects, not just identifiers
      expect(result.data[0]?.attributes.body).toBe("Nice");
    }),
  );

  it.effect("fetches relationship linkage (GET /articles/:id/relationships/comments)", () =>
    Effect.gen(function* () {
      const result = yield* withHandlers(
        Effect.gen(function* () {
          const client = yield* buildClient;
          return yield* client.articles.commentsRelationship({
            params: { id: Article.Id.make("1") },
            query: {},
          });
        }),
      );

      // Identifiers only — no attributes
      expect(result.data).toEqual([{ type: "comments", id: "5" }]);
      expect(result.links?.self).toBe("/articles/1/relationships/comments");
      expect(result.links?.related).toBe("/articles/1/comments");
    }),
  );

  it.effect("replaces a to-one relationship (PATCH /articles/:id/relationships/author)", () =>
    Effect.gen(function* () {
      const result = yield* withHandlers(
        Effect.gen(function* () {
          const client = yield* buildClient;
          return yield* client.articles.updateAuthorRelationship({
            params: { id: Article.Id.make("1") },
            payload: { data: Person.ref("42") },
          });
        }),
      );

      expect(result.data).toEqual({ type: "people", id: "42" });
    }),
  );

  it.effect("clears an optional to-one relationship (PATCH with null data)", () =>
    Effect.gen(function* () {
      const result = yield* withHandlers(
        Effect.gen(function* () {
          const client = yield* buildClient;
          return yield* client.articles.updateAuthorRelationship({
            params: { id: Article.Id.make("1") },
            payload: { data: null },
          });
        }),
      );

      expect(result.data).toBeNull();
    }),
  );

  it.effect("adds to a to-many relationship (POST /articles/:id/relationships/comments)", () =>
    Effect.gen(function* () {
      const result = yield* withHandlers(
        Effect.gen(function* () {
          const client = yield* buildClient;
          return yield* client.articles.addCommentsRelationship({
            params: { id: Article.Id.make("1") },
            payload: { data: [Comment.ref("12")] },
          });
        }),
      );

      // Existing linkage plus the added identifier
      expect(result.data).toEqual([
        { type: "comments", id: "5" },
        { type: "comments", id: "12" },
      ]);
    }),
  );

  it.effect(
    "removes from a to-many relationship (DELETE /articles/:id/relationships/comments, 204)",
    () =>
      Effect.gen(function* () {
        const result = yield* withHandlers(
          Effect.gen(function* () {
            const client = yield* buildClient;
            return yield* client.articles.removeCommentsRelationship({
              params: { id: Article.Id.make("1") },
              payload: { data: [Comment.ref("5")] },
            });
          }),
        );

        expect(result).toBeUndefined();
      }),
  );

  it.effect("relationship endpoints surface domain errors as typed tagged errors", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        withHandlers(
          Effect.gen(function* () {
            const client = yield* buildClient;
            return yield* client.articles.commentsRelationship({
              params: { id: Article.Id.make("missing") },
              query: {},
            });
          }),
        ),
      );

      assert(Exit.isFailure(exit));
      assert(
        Option.exists(
          Cause.findErrorOption(exit.cause),
          (error) => error instanceof ArticleNotFound,
        ),
      );
    }),
  );
});

// ---------------------------------------------------------------------------
// Type-level guarantees
// ---------------------------------------------------------------------------

describe("type-level guarantees", () => {
  it("handler error channels are restricted to declared errors", () => {
    // fetch declares ArticleNotFound, so its handler may fail with it;
    // create declares no errors, so its error channel is never.
    type FetchError = typeof fetchArticle extends { readonly "~Error": { readonly Type: infer E } }
      ? E
      : never;
    expectTypeOf<ArticleNotFound>().toMatchTypeOf<FetchError>();
  });

  it("query schemas are attached to fetch/list endpoints", () => {
    expect(fetchArticle.query).toBeDefined();
    expect(listArticles.query).toBeDefined();
    // create/update/delete have no query parameters
    expect(createArticle.query).toBeUndefined();
    expect(updateArticle.query).toBeUndefined();
    expect(deleteArticle.query).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Whole-resource generation — Endpoint.resource / Group.resource
// ---------------------------------------------------------------------------

describe("Endpoint.resource / Group.resource", () => {
  // Article here has `author: optional(Person)` (to-one) and
  // `comments: many(Comment)` (to-many), so the full generated set is:
  const fullEndpointNames = [
    "get",
    "list",
    "create",
    "update",
    "delete",
    "author",
    "authorRelationship",
    "updateAuthorRelationship",
    "comments",
    "commentsRelationship",
    "updateCommentsRelationship",
    "addCommentsRelationship",
    "removeCommentsRelationship",
  ];

  it("Endpoint.resource emits the full CRUD + relationship endpoint set in order", () => {
    const endpoints = Endpoint.resource(Article, { error: [ArticleNotFound] });
    expect(endpoints.map((endpoint) => endpoint.identifier)).toEqual(fullEndpointNames);
  });

  it("Group.resource builds a group named after the resource with that endpoint set", () => {
    const group = Group.resource(Article, { error: [ArticleNotFound] });
    expect(group.identifier).toBe("articles");
    expect(Record.keys(group.endpoints)).toEqual(fullEndpointNames);
  });

  it("derives query parameters: list & to-many related carry a query schema; create/update/delete don't", () => {
    const endpoints = Endpoint.resource(Article, {
      page: Query.Page.Offset,
      filter: { author: Schema.optionalKey(Schema.String) },
    });
    const byName = Record.fromEntries(endpoints.map((endpoint) => [endpoint.identifier, endpoint]));
    expect(named(byName, "list").query).toBeDefined();
    expect(named(byName, "comments").query).toBeDefined(); // paginated related collection
    expect(named(byName, "author").query).toBeDefined(); // include/fields on the to-one related URL
    expect(named(byName, "create").query).toBeUndefined();
    expect(named(byName, "update").query).toBeUndefined();
    expect(named(byName, "delete").query).toBeUndefined();
  });

  it("conventional methods and paths", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article).map((endpoint) => [endpoint.identifier, endpoint]),
    );
    expect([named(byName, "delete").method, named(byName, "delete").path]).toEqual([
      "DELETE",
      "/articles/:id",
    ]);
    expect([named(byName, "comments").method, named(byName, "comments").path]).toEqual([
      "GET",
      "/articles/:id/comments",
    ]);
    expect([
      named(byName, "addCommentsRelationship").method,
      named(byName, "addCommentsRelationship").path,
    ]).toEqual(["POST", "/articles/:id/relationships/comments"]);
  });

  it("`endpoints` object omits ops set to `false`; `relationships: false` drops relationship endpoints", () => {
    const group = Group.resource(Article, {
      endpoints: { create: false, update: false, delete: false },
      relationships: false,
    });
    expect(Record.keys(group.endpoints)).toEqual(["get", "list"]);
  });

  it("`relationships: false` keeps CRUD but drops relationship endpoints", () => {
    const group = Group.resource(Article, { relationships: false });
    expect(Record.keys(group.endpoints)).toEqual(["get", "list", "create", "update", "delete"]);
  });

  it("`endpoints` object can rename/repath and re-error individual endpoints", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article, {
        endpoints: {
          get: { name: "show", path: "/articles/:id/full" },
          create: { error: [ArticleNotFound] },
        },
      }).map((endpoint) => [endpoint.identifier, endpoint]),
    );
    expect(named(byName, "show").method).toBe("GET");
    expect(named(byName, "show").path).toBe("/articles/:id/full");
    // the renamed endpoint replaces the default "get" name
    expect(byName["get"]).toBeUndefined();
  });

  it("`relationships` object excludes named relationships (others stay)", () => {
    const group = Group.resource(Article, { relationships: { comments: false } });
    const keys = Record.keys(group.endpoints);
    // author relationship endpoints remain; comments' are gone
    expect(keys).toContain("author");
    expect(keys).not.toContain("comments");
    expect(keys).not.toContain("addCommentsRelationship");
  });

  it("per-endpoint `include: false` removes `?include=` for just that endpoint", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article, {
        include: true,
        endpoints: { get: { include: false } },
      }).map((endpoint) => [endpoint.identifier, endpoint]),
    );
    const getQuery = named(byName, "get").query;
    assert(isCodec(getQuery));
    const listQuery = named(byName, "list").query;
    assert(isCodec(listQuery));
    // list keeps `include`; get dropped it (the param is gone from get's query)
    expect(Schema.decodeSync(listQuery)({ include: "author" })).toHaveProperty("include", [
      "author",
    ]);
    expect(Schema.decodeSync(getQuery)({ include: "author" })).not.toHaveProperty("include");
  });

  it("`meta` as a function extends the resource's base meta rather than overriding it", () => {
    const Widget = Resource("widgets", {
      attributes: { name: Schema.NonEmptyString },
      meta: Schema.Struct({ revision: Schema.Int }),
    });
    const byName = Record.fromEntries(
      Endpoint.resource(Widget, {
        relationships: false,
        meta: (base) => Schema.Struct({ ...base.fields, total: Schema.Int }),
      }).map((endpoint) => [endpoint.identifier, endpoint]),
    );
    // the list success document's meta now carries both the base `revision` and the added `total`
    const successSchema = [...named(byName, "list").success][0];
    assert(isCodec(successSchema));
    const decoded = Schema.decodeSync(successSchema)({
      data: [{ type: "widgets", id: "1", attributes: { name: "Gear" } }],
      meta: { revision: 3, total: 1 },
    });
    expect(decoded).toHaveProperty("meta", { revision: 3, total: 1 });
  });

  it("`meta` as a schema class replaces the base meta rather than being called", () => {
    class Stats extends Schema.Class<Stats, { readonly brand: unique symbol }>("Stats")({
      total: Schema.Int,
    }) {}
    const byName = Record.fromEntries(
      Endpoint.resource(Article, { relationships: false, meta: Stats }).map((endpoint) => [
        endpoint.identifier,
        endpoint,
      ]),
    );
    const successSchema = [...named(byName, "list").success][0];
    assert(isCodec(successSchema));
    const decoded = Schema.decodeSync(successSchema)({
      data: [],
      meta: { total: 0 },
    });
    expect(decoded).toHaveProperty("meta", expect.any(Stats));
  });

  // Comment has a single `author: one(Person)` relationship → 8 endpoints.
  const commentsGroup = Group.resource(Comment);
  const CommentApi = HttpApi.make("blog").add(commentsGroup);

  const CommentsLive = HttpApiBuilder.group(CommentApi, "comments", (handlers) =>
    handlers
      .handle("get", () => Effect.succeed(Handlers.data(sampleComment)))
      .handle("list", () => Effect.succeed(Handlers.collection([sampleComment])))
      .handle("create", ({ payload }) =>
        Effect.succeed(
          Handlers.data(
            Comment.make({
              id: Comment.Id.make("new"),
              attributes: payload.data.attributes,
              relationships: { author: payload.data.relationships.author },
            }),
          ),
        ),
      )
      .handle("update", () => Effect.succeed(Handlers.data(sampleComment)))
      .handle("delete", () => Effect.void)
      .handle("author", ({ params }) =>
        Effect.succeed(
          Handlers.data(samplePerson, {
            self: Handlers.relatedLink("comments", params.id, "author"),
          }),
        ),
      )
      .handle("authorRelationship", ({ params }) =>
        Effect.succeed(
          Handlers.linkage(sampleCommentAuthor, {
            self: Handlers.relationshipLink("comments", params.id, "author"),
            related: Handlers.relatedLink("comments", params.id, "author"),
          }),
        ),
      )
      .handle("updateAuthorRelationship", ({ payload }) =>
        Effect.succeed(Handlers.linkage(payload.data)),
      ),
  );

  const providedCommentsLive = Layer.provideMerge(
    CommentsLive,
    Layer.merge(Middleware.layer, layerPlatform),
  );
  const withComments = <A, E>(
    effect: Effect.Effect<A, E, Layer.Success<typeof providedCommentsLive> | Scope.Scope>,
  ): Effect.Effect<A, E, Layer.Success<typeof providedCommentsLive>> => Effect.scoped(effect);

  it.layer(providedCommentsLive, { buildPerTest: true })((it) => {
    it.effect(
      "round-trips through a fully generated group (every endpoint handled & callable)",
      () =>
        Effect.gen(function* () {
          const result = yield* withComments(
            Effect.gen(function* () {
              const client = yield* HttpApiTest.groups(CommentApi, ["comments"]);
              const fetched = yield* client.comments.get({
                params: { id: Comment.Id.make("5") },
                query: {},
              });
              const author = yield* client.comments.author({
                params: { id: Comment.Id.make("5") },
                query: {},
              });
              const deleted = yield* client.comments.delete({
                params: { id: Comment.Id.make("5") },
              });

              return { fetched, author, deleted };
            }),
          );

          expect(result.fetched.data).toMatchObject({ type: "comments", id: "5" });
          expect(result.author.data).toMatchObject({ type: "people", id: "9" });
          expect(result.deleted).toBeUndefined();
        }),
    );
  });
});

// ---------------------------------------------------------------------------
// Write-payload override (Endpoint.create / Endpoint.update)
// ---------------------------------------------------------------------------

// Reads the payload schema off a constructed endpoint, as the relationship
// payload tests above do.
const payloadSchemaOf = (endpoint: {
  readonly payload: ReadonlyMap<string, { readonly schemas: ReadonlyArray<unknown> }>;
}): Schema.Codec<unknown, unknown> => {
  const schema = headOf([...endpoint.payload.values()]).schemas[0];
  assert(isCodec(schema));
  return schema;
};

describe("Endpoint.create / Endpoint.update payload override", () => {
  const envelopedCreate = {
    data: {
      type: "articles",
      attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
    },
  };
  const flatCreate = { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" };

  it("defaults create to the JSON:API envelope (regression: unchanged without `payload`)", () => {
    const schema = payloadSchemaOf(Endpoint.create(Article));
    expect(Schema.decodeSync(schema)(envelopedCreate)).toMatchObject({
      data: { type: "articles", attributes: { title: "Hello" } },
    });
    // …and still rejects the flat shape, exactly as before this option existed.
    expect(() => Schema.decodeSync(schema)(flatCreate)).toThrow();
  });

  it("defaults update to the JSON:API envelope (regression: unchanged without `payload`)", () => {
    const schema = payloadSchemaOf(Endpoint.update(Article));
    expect(
      Schema.decodeSync(schema)({
        data: { type: "articles", id: "1", attributes: { title: "Hi" } },
      }),
    ).toMatchObject({ data: { type: "articles", id: "1" } });
    expect(() => Schema.decodeSync(schema)({ id: "1", title: "Hi" })).toThrow();
  });

  it("accepts a flat command input when `payload` is supplied", () => {
    const schema = payloadSchemaOf(Endpoint.create(Article, { payload: Article.createInput }));
    expect(Schema.decodeSync(schema)(flatCreate)).toMatchObject({
      title: "Hello",
      body: "World",
    });
    // the envelope is no longer the contract
    expect(() => Schema.decodeSync(schema)(envelopedCreate)).toThrow();
  });

  it("accepts a flat update input, keeping the id as the payload's validation authority", () => {
    const schema = payloadSchemaOf(Endpoint.update(Article, { payload: Article.updateInput }));
    expect(Schema.decodeSync(schema)({ id: "1", title: "Hi" })).toMatchObject({
      id: "1",
      title: "Hi",
    });
  });

  it("changes only the payload — name, method, path, params and middleware are untouched", () => {
    const flat = Endpoint.update(Article, { payload: Article.updateInput });
    const enveloped = Endpoint.update(Article);
    expect([flat.identifier, flat.method, flat.path]).toEqual([
      enveloped.identifier,
      enveloped.method,
      enveloped.path,
    ]);
    expect([...flat.middlewares].map((key) => key.key)).toEqual(
      [...enveloped.middlewares].map((key) => key.key),
    );
  });

  it("types the overridden payload as the supplied schema", () => {
    const flat = Endpoint.create(Article, { payload: Article.createInput });
    expectTypeOf<HttpApiEndpoint.Payload<typeof flat>["Type"]>().toEqualTypeOf<
      typeof Article.createInput.Type
    >();

    const enveloped = Endpoint.create(Article);
    expectTypeOf<HttpApiEndpoint.Payload<typeof enveloped>["Type"]>().toEqualTypeOf<
      typeof Article.createPayload.Type
    >();
  });

  it("threads through Endpoint.resource's per-endpoint create/update config", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article, {
        relationships: false,
        endpoints: {
          create: { payload: Article.createInput },
          update: { payload: Article.updateInput },
        },
      }).map((endpoint) => [endpoint.identifier, endpoint]),
    );
    expect(Schema.decodeSync(payloadSchemaOf(named(byName, "create")))(flatCreate)).toMatchObject({
      title: "Hello",
    });
    expect(
      Schema.decodeSync(payloadSchemaOf(named(byName, "update")))({ id: "1", title: "Hi" }),
    ).toMatchObject({
      id: "1",
    });
  });

  it("leaves Endpoint.resource's write payloads enveloped when no override is given (regression)", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article, { relationships: false }).map((endpoint) => [
        endpoint.identifier,
        endpoint,
      ]),
    );
    expect(
      Schema.decodeSync(payloadSchemaOf(named(byName, "create")))(envelopedCreate),
    ).toMatchObject({
      data: { type: "articles" },
    });
    expect(() => Schema.decodeSync(payloadSchemaOf(named(byName, "create")))(flatCreate)).toThrow();
  });

  it("threads through Group.resource, typed end to end", () => {
    const group = Group.resource(Article, {
      relationships: false,
      endpoints: { create: { payload: Article.createInput }, update: false, delete: false },
    });
    expectTypeOf<HttpApiEndpoint.Payload<typeof group.endpoints.create>["Type"]>().toEqualTypeOf<
      typeof Article.createInput.Type
    >();
  });
});

describe("HTTP round-trip with a flat write payload", () => {
  const FlatApi = HttpApi.make("flat-blog").add(
    Group.make(
      Article,
      Endpoint.create(Article, { payload: Article.createInput }),
      Endpoint.update(Article, { payload: Article.updateInput, error: [ArticleNotFound] }),
    ),
  );

  const FlatLive = HttpApiBuilder.group(FlatApi, "articles", (handlers) =>
    handlers
      .handle("create", ({ payload }) =>
        Effect.succeed({
          data: Article.make({
            id: Article.Id.make("new-id"),
            // `payload` is the flat attributes struct — no `.data` envelope
            attributes: payload,
            relationships: { author: { data: null }, comments: { data: [] } },
          }),
        }),
      )
      .handle("update", ({ params, payload }) =>
        loadArticle(params.id).pipe(
          Effect.map((article) => ({
            data: Article.make({
              ...article,
              attributes: {
                ...article.attributes,
                ...definedMember("title", payload.title),
              },
            }),
          })),
        ),
      ),
  );

  const providedFlatLive = Layer.provideMerge(
    FlatLive,
    Layer.merge(Middleware.layer, layerPlatform),
  );
  const run = <A, E>(
    effect: Effect.Effect<A, E, Layer.Success<typeof providedFlatLive> | Scope.Scope>,
  ): Effect.Effect<A, E, Layer.Success<typeof providedFlatLive>> => Effect.scoped(effect);

  it.layer(providedFlatLive, { buildPerTest: true })((it) => {
    it.effect("creates from a flat body and still answers with a JSON:API document (201)", () =>
      Effect.gen(function* () {
        const result = yield* run(
          Effect.gen(function* () {
            const client = yield* HttpApiTest.groups(FlatApi, ["articles"]);
            return yield* client.articles.create({
              payload: {
                title: "New article",
                body: "Contents",
                createdAt: at("2024-06-01T00:00:00.000Z"),
              },
            });
          }),
        );

        expect(result.data).toMatchObject({ type: "articles", id: "new-id" });
        expect(result.data.attributes.title).toBe("New article");
        expect(result.data.attributes.createdAt).toBeInstanceOf(Date);
      }),
    );

    it.effect("updates from a flat body carrying the id", () =>
      Effect.gen(function* () {
        const result = yield* run(
          Effect.gen(function* () {
            const client = yield* HttpApiTest.groups(FlatApi, ["articles"]);
            return yield* client.articles.update({
              params: { id: Article.Id.make("1") },
              payload: { id: Article.Id.make("1"), title: "Updated" },
            });
          }),
        );

        expect(result.data.attributes.title).toBe("Updated");
        // the untouched attribute survives
        expect(result.data.attributes.body).toBe("World");
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Delete success override (Endpoint.delete)
// ---------------------------------------------------------------------------

describe("Endpoint.delete success override", () => {
  // The tombstone contract: a soft delete answers with the resource document
  // rather than an empty 204 body.
  const Tombstone = Article.document();

  const TombstoneApi = HttpApi.make("tombstone-blog").add(
    Group.make(Article, Endpoint.delete(Article, { success: Tombstone, error: [ArticleNotFound] })),
  );

  const TombstoneLive = HttpApiBuilder.group(TombstoneApi, "articles", (handlers) =>
    handlers.handle("delete", ({ params }) =>
      loadArticle(params.id).pipe(Effect.map((article) => ({ data: article }))),
    ),
  );

  // The 204 default and a document success differ only in the response, so the
  // assertions are on the wire: status and content type.
  // Each api is served through its own typed group layer.
  const request = async (
    apiLayer: Layer.Layer<
      never,
      never,
      | HttpRouter.HttpRouter
      | Layer.Success<typeof layerPlatform>
      | Layer.Success<typeof Middleware.layer>
    >,
    url: string,
  ) => {
    const { dispose, handler } = HttpRouter.toWebHandler(
      apiLayer.pipe(Layer.provide(Middleware.layer), Layer.provide(layerPlatform)),
    );
    onTestFinished(() => dispose());
    const response = await handler(new Request(url, { method: "DELETE" }));
    const text = await response.text();
    return {
      status: response.status,
      contentType: response.headers.get("content-type"),
      body: text === "" ? undefined : parse(text),
    };
  };

  it("answers 204 with an empty body when no `success` is given (regression: unchanged default)", async () => {
    const response = await request(
      HttpApiBuilder.layer(Api).pipe(Layer.provide(ArticlesLive)),
      "http://localhost/articles/1",
    );
    expect(response.status).toBe(204);
    expect(response.body).toBeUndefined();
  });

  it("answers 200 with the tombstone document when `success` is a resource document", async () => {
    const response = await request(
      HttpApiBuilder.layer(TombstoneApi).pipe(Layer.provide(TombstoneLive)),
      "http://localhost/articles/1",
    );
    expect(response.status).toBe(200);
    expect(response.contentType).toContain(MEDIA_TYPE);
    expect(response.body).toMatchObject({
      data: { type: "articles", id: "1", attributes: { title: "Hello" } },
    });
  });

  it("honours an explicit `status` alongside the overridden success schema", async () => {
    const AcceptedApi = HttpApi.make("accepted-blog").add(
      Group.make(Article, Endpoint.delete(Article, { success: Tombstone, status: 202 })),
    );
    const AcceptedLive = HttpApiBuilder.group(AcceptedApi, "articles", (handlers) =>
      handlers.handle("delete", () => Effect.succeed({ data: sampleArticle })),
    );
    const response = await request(
      HttpApiBuilder.layer(AcceptedApi).pipe(Layer.provide(AcceptedLive)),
      "http://localhost/articles/1",
    );
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ data: { type: "articles", id: "1" } });
  });

  it("types the overridden success as the supplied schema, and the default as void", () => {
    const tombstone = Endpoint.delete(Article, { success: Tombstone });
    expectTypeOf<HttpApiEndpoint.Success<typeof tombstone>["Type"]>().toEqualTypeOf<
      typeof Tombstone.Type
    >();

    const noContent = Endpoint.delete(Article);
    expectTypeOf<HttpApiEndpoint.Success<typeof noContent>["Type"]>().toEqualTypeOf<void>();
  });

  it("changes only the success — name, method, path and middleware are untouched", () => {
    const tombstone = Endpoint.delete(Article, { success: Tombstone });
    expect([tombstone.identifier, tombstone.method, tombstone.path]).toEqual([
      deleteArticle.identifier,
      deleteArticle.method,
      deleteArticle.path,
    ]);
    expect([...tombstone.middlewares].map((key) => key.key)).toEqual(
      [...deleteArticle.middlewares].map((key) => key.key),
    );
  });

  it("threads through Endpoint.resource's per-endpoint delete config", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article, {
        relationships: false,
        endpoints: { delete: { success: Tombstone } },
      }).map((endpoint) => [endpoint.identifier, endpoint]),
    );
    expect(HttpApiSchema.isNoContent(headOf([...named(byName, "delete").success]).ast)).toBe(false);
  });

  it("leaves Endpoint.resource's delete at 204 when no override is given (regression)", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article, { relationships: false }).map((endpoint) => [
        endpoint.identifier,
        endpoint,
      ]),
    );
    expect(HttpApiSchema.isNoContent(headOf([...named(byName, "delete").success]).ast)).toBe(true);
  });

  it("threads through Group.resource, typed end to end", () => {
    const group = Group.resource(Article, {
      relationships: false,
      endpoints: {
        get: false,
        list: false,
        create: false,
        update: false,
        delete: { success: Tombstone },
      },
    });
    expectTypeOf<HttpApiEndpoint.Success<typeof group.endpoints.delete>["Type"]>().toEqualTypeOf<
      typeof Tombstone.Type
    >();
  });
});

// ---------------------------------------------------------------------------
// Query override (Endpoint.list)
// ---------------------------------------------------------------------------

describe("Endpoint.list query override", () => {
  // A flat list contract: the page cursor is bracketed on the wire but decoded
  // flat, alongside an entity filter and a flag JSON:API has no family for.
  const FlatListQuery = Query.bracketPageKeys(
    Schema.Struct({
      ...Query.Page.offset({ maxLimit: 100 }),
      sort: Schema.optionalKey(Schema.String),
      authorId: Schema.optionalKey(Schema.String),
      includeDeleted: Schema.optionalKey(Schema.Literals(["true", "false"])),
    }),
  );

  const queryOf = (
    endpoint: Pick<HttpApiEndpoint.Top, "query">,
  ): Schema.Codec<unknown, unknown> => {
    const schema = endpoint.query;

    assert(isCodec(schema));

    return schema;
  };

  it("composes the query from the feature options when none is given (regression: unchanged default)", () => {
    const endpoint = Endpoint.list(Article, {
      include: true,
      sort: true,
      page: Query.Page.Offset,
      filter: { author: Schema.optionalKey(Schema.String) },
    });
    // …decoding the spec's bracket families into the nested shape, as before
    // this option existed.
    expect(
      Schema.decodeSync(queryOf(endpoint))({
        include: "author",
        sort: "-createdAt",
        "page[offset]": "20",
        "page[limit]": "10",
        "filter[author]": "9",
      }),
    ).toEqual({
      include: ["author"],
      sort: [{ field: "createdAt", direction: "desc" }],
      page: { offset: 20, limit: 10 },
      filter: { author: "9" },
    });
  });

  it("replaces the whole composition when `query` is supplied", () => {
    const endpoint = Endpoint.list(Article, { query: FlatListQuery });
    expect(
      Schema.decodeSync(queryOf(endpoint))({
        "page[offset]": "20",
        "page[limit]": "10",
        sort: "-createdAt",
        authorId: "9",
        includeDeleted: "true",
      }),
      // decoded flat — no `page` / `filter` nesting, and `includeDeleted`
      // never becomes `filter[includeDeleted]`
    ).toEqual({ offset: 20, limit: 10, sort: "-createdAt", authorId: "9", includeDeleted: "true" });
  });

  it("ignores the feature options once `query` is supplied", () => {
    const endpoint = Endpoint.list(Article, {
      include: true,
      page: Query.Page.Offset,
      filter: { author: Schema.optionalKey(Schema.String) },
      query: FlatListQuery,
    });
    // the package-composed families are gone: `filter[author]` is now excess
    expect(() =>
      Schema.decodeSync(queryOf(endpoint))(
        { "filter[author]": "9" },
        { onExcessProperty: "error" },
      ),
    ).toThrow();
  });

  it("changes only the query — name, method, path, success and middleware are untouched", () => {
    const flat = Endpoint.list(Article, { query: FlatListQuery });
    const composed = Endpoint.list(Article);
    expect([flat.identifier, flat.method, flat.path]).toEqual([
      composed.identifier,
      composed.method,
      composed.path,
    ]);
    expect([...flat.middlewares].map((key) => key.key)).toEqual(
      [...composed.middlewares].map((key) => key.key),
    );
  });

  it("types the overridden query as the supplied schema", () => {
    const flat = Endpoint.list(Article, { query: FlatListQuery });
    expectTypeOf<HttpApiEndpoint.Query<typeof flat>["Type"]>().toEqualTypeOf<
      typeof FlatListQuery.Type
    >();

    const composed = Endpoint.list(Article, { page: Query.Page.Offset });
    expectTypeOf<HttpApiEndpoint.Query<typeof composed>["Type"]>().toEqualTypeOf<{
      readonly page?: { readonly offset?: number; readonly limit?: number };
    }>();
  });

  it("threads through Endpoint.resource's per-endpoint list config", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article, {
        relationships: false,
        endpoints: { list: { query: FlatListQuery } },
      }).map((endpoint) => [endpoint.identifier, endpoint]),
    );
    expect(
      Schema.decodeSync(queryOf(named(byName, "list")))({ "page[limit]": "10", authorId: "9" }),
    ).toEqual({
      limit: 10,
      authorId: "9",
    });
  });

  it("leaves Endpoint.resource's list query package-composed when no override is given (regression)", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article, { relationships: false, page: Query.Page.Offset }).map(
        (endpoint) => [endpoint.identifier, endpoint],
      ),
    );
    expect(
      Schema.decodeSync(queryOf(named(byName, "list")))({ "page[limit]": "10", include: "author" }),
    ).toEqual({
      page: { limit: 10 },
      include: ["author"],
    });
  });

  it("threads through Group.resource, typed end to end", () => {
    const group = Group.resource(Article, {
      relationships: false,
      endpoints: {
        get: false,
        create: false,
        update: false,
        delete: false,
        list: { query: FlatListQuery },
      },
    });
    expectTypeOf<HttpApiEndpoint.Query<typeof group.endpoints.list>["Type"]>().toEqualTypeOf<
      typeof FlatListQuery.Type
    >();
  });
});

describe("HTTP round-trip with an overridden list query", () => {
  const FlatListQuery = Query.bracketPageKeys(
    Schema.Struct({
      ...Query.Page.offset({ maxLimit: 100 }),
      authorId: Schema.optionalKey(Schema.String),
    }),
  );

  const FlatApi = HttpApi.make("flat-list-blog").add(
    Group.make(
      Article,
      Endpoint.list(Article, { query: FlatListQuery, meta: Schema.Struct({ total: Schema.Int }) }),
    ),
  );

  const FlatLive = HttpApiBuilder.group(FlatApi, "articles", (handlers) =>
    handlers.handle("list", ({ query }) =>
      Effect.succeed({
        // the handler consumes the flat struct directly — no `query.page`
        data: query.authorId === "9" ? [sampleArticle].slice(0, query.limit ?? 1) : [],
        meta: { total: query.offset ?? 0 },
      }),
    ),
  );

  it.layer(Layer.provideMerge(FlatLive, Layer.merge(Middleware.layer, layerPlatform)))((it) => {
    it.effect("decodes the bracketed page cursor flat and serves a JSON:API collection", () =>
      Effect.gen(function* () {
        const client = yield* HttpApiTest.groups(FlatApi, ["articles"]);
        const result = yield* client.articles.list({
          query: { offset: 3, limit: 1, authorId: "9" },
        });

        expect(result.data).toHaveLength(1);
        expect(result.data[0]).toMatchObject({ type: "articles", id: "1" });
        expect(result.meta).toEqual({ total: 3 });
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Constrained include paths (Endpoint.get / Endpoint.list)
// ---------------------------------------------------------------------------

describe("Endpoint include path constraints", () => {
  const queryOf = (
    endpoint: Pick<HttpApiEndpoint.Top, "query">,
  ): Schema.Codec<unknown, unknown> => {
    const schema = endpoint.query;
    assert(isCodec(schema));
    return schema;
  };

  it("advertises the whole graph at depth 2 when `include: true` (regression: the default)", () => {
    const endpoint = Endpoint.get(Article, { include: true });
    expect(
      Schema.decodeSync(queryOf(endpoint))({ include: "author,comments,comments.author" }),
    ).toEqual({
      include: ["author", "comments", "comments.author"],
    });
  });

  it("narrows `get` to an explicit allow-list", () => {
    const endpoint = Endpoint.get(Article, { include: { paths: ["author"] } });
    expect(Schema.decodeSync(queryOf(endpoint))({ include: "author" })).toEqual({
      include: ["author"],
    });
    // the depth-2 path the resolver can't populate is a 400 now, not a 200
    // carrying an empty `included`
    expect(() => Schema.decodeSync(queryOf(endpoint))({ include: "comments.author" })).toThrow();
    expectTypeOf<HttpApiEndpoint.Query<typeof endpoint>["Type"]>().toEqualTypeOf<{
      readonly include?: ReadonlyArray<"author">;
    }>();
  });

  it("narrows `list` by depth", () => {
    const endpoint = Endpoint.list(Article, { include: { depth: 1 } });
    expect(Schema.decodeSync(queryOf(endpoint))({ include: "author,comments" })).toEqual({
      include: ["author", "comments"],
    });
    expect(() => Schema.decodeSync(queryOf(endpoint))({ include: "comments.author" })).toThrow();
    expectTypeOf<HttpApiEndpoint.Query<typeof endpoint>["Type"]>().toEqualTypeOf<{
      readonly include?: ReadonlyArray<"author" | "comments">;
    }>();
  });

  it("threads through Endpoint.resource, per endpoint and top level", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article, {
        include: { depth: 1 },
        endpoints: { get: { include: { paths: ["author"] } } },
      }).map((endpoint) => [endpoint.identifier, endpoint]),
    );

    // the per-endpoint allow-list wins on `get`
    expect(() =>
      Schema.decodeSync(queryOf(named(byName, "get")))({ include: "comments" }),
    ).toThrow();
    // `list` inherits the top-level depth bound
    expect(Schema.decodeSync(queryOf(named(byName, "list")))({ include: "comments" })).toEqual({
      include: ["comments"],
    });
    expect(() =>
      Schema.decodeSync(queryOf(named(byName, "list")))({ include: "comments.author" }),
    ).toThrow();
    // a relationship endpoint's paths are its *target's* graph, so it only
    // inherits that `include` is on
    expect(Schema.decodeSync(queryOf(named(byName, "comments")))({ include: "author" })).toEqual({
      include: ["author"],
    });
  });

  it("leaves Endpoint.resource advertising the full depth-2 graph by default (regression)", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article, { relationships: false }).map((endpoint) => [
        endpoint.identifier,
        endpoint,
      ]),
    );
    expect(
      Schema.decodeSync(queryOf(named(byName, "list")))({ include: "comments.author" }),
    ).toEqual({
      include: ["comments.author"],
    });
  });

  it("threads through Group.resource, typed end to end", () => {
    const group = Group.resource(Article, {
      relationships: false,
      include: { paths: ["author"] },
      endpoints: { create: false, update: false, delete: false },
    });
    expectTypeOf<HttpApiEndpoint.Query<typeof group.endpoints.get>["Type"]>().toEqualTypeOf<{
      readonly include?: ReadonlyArray<"author">;
      readonly fields?: {
        readonly articles?: ReadonlyArray<"title" | "body" | "createdAt" | "author" | "comments">;
        readonly people?: ReadonlyArray<"firstName" | "lastName">;
        readonly comments?: ReadonlyArray<"body" | "author">;
      };
    }>();
  });
});

// ---------------------------------------------------------------------------
// Success document override (Endpoint.get / list / create / update)
// ---------------------------------------------------------------------------

// Reads the success schema off a constructed endpoint.
const successSchemaOf = (endpoint: {
  readonly success: Iterable<unknown>;
}): Schema.Codec<unknown, unknown> => {
  const schema = [...endpoint.success][0];
  assert(isCodec(schema));
  return schema;
};

describe("primary-data success override", () => {
  // The wire variant of the resource: identical but for its link members, which
  // are plain strings. A resource's own `links.self` is `Document.Link`, so it
  // decodes an absolute reference to a `URL` — the right model of the spec, and
  // the wrong type for an api whose assembler stringifies every link before the
  // document leaves the server, and whose generated client consumes strings.
  const WireArticle = Schema.Struct({
    ...Article.fields,
    links: Schema.optionalKey(Schema.Struct({ self: Schema.optionalKey(Schema.String) })),
  });
  const WireDocument = Document.DataDocument(WireArticle);
  const WireCollection = Document.CollectionDocument(WireArticle);

  // Today's defaults, which the option must leave undisturbed.
  const StandardDocument = Article.document();
  const StandardCollection = Article.collection();

  const wireArticle = {
    type: "articles",
    id: "1",
    attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
    links: { self: "https://api.example.com/articles/1" },
  };

  it("decodes `links.self` as a URL by default (regression: unchanged without `success`)", () => {
    const decoded = Schema.decodeSync(successSchemaOf(fetchArticle))({ data: wireArticle });
    expect(decoded).toHaveProperty(["data", "links", "self"], expect.any(URL));
  });

  it("decodes `links.self` as a plain string when `success` is the wire variant", () => {
    const wire = Endpoint.get(Article, { success: WireDocument });
    const decoded = Schema.decodeSync(successSchemaOf(wire))({ data: wireArticle });
    expect(decoded).toHaveProperty(["data", "links", "self"], "https://api.example.com/articles/1");
  });

  it("types the overridden success as the supplied schema, and the default as the resource document", () => {
    const wire = Endpoint.get(Article, { success: WireDocument });
    expectTypeOf<HttpApiEndpoint.Success<typeof wire>["Type"]>().toEqualTypeOf<
      typeof WireDocument.Type
    >();

    const standard = Endpoint.get(Article);
    expectTypeOf<HttpApiEndpoint.Success<typeof standard>["Type"]>().toEqualTypeOf<
      typeof StandardDocument.Type
    >();
  });

  it("types list's overridden success as the supplied collection, and the default as the resource collection", () => {
    const wire = Endpoint.list(Article, { success: WireCollection });
    expectTypeOf<HttpApiEndpoint.Success<typeof wire>["Type"]>().toEqualTypeOf<
      typeof WireCollection.Type
    >();

    const standard = Endpoint.list(Article);
    expectTypeOf<HttpApiEndpoint.Success<typeof standard>["Type"]>().toEqualTypeOf<
      typeof StandardCollection.Type
    >();
  });

  it("types create's and update's overridden success, leaving their payloads alone", () => {
    const created = Endpoint.create(Article, { success: WireDocument });
    expectTypeOf<HttpApiEndpoint.Success<typeof created>["Type"]>().toEqualTypeOf<
      typeof WireDocument.Type
    >();
    expectTypeOf<HttpApiEndpoint.Payload<typeof created>["Type"]>().toEqualTypeOf<
      typeof Article.createPayload.Type
    >();

    // …and the two overrides compose: a flat command input in, a wire document out
    const flat = Endpoint.update(Article, { payload: Article.updateInput, success: WireDocument });
    expectTypeOf<HttpApiEndpoint.Success<typeof flat>["Type"]>().toEqualTypeOf<
      typeof WireDocument.Type
    >();
    expectTypeOf<HttpApiEndpoint.Payload<typeof flat>["Type"]>().toEqualTypeOf<
      typeof Article.updateInput.Type
    >();
  });

  it("changes only the success — name, method, path and middleware are untouched", () => {
    const wire = Endpoint.list(Article, { success: WireCollection });
    const standard = Endpoint.list(Article);
    expect([wire.identifier, wire.method, wire.path]).toEqual([
      standard.identifier,
      standard.method,
      standard.path,
    ]);
    expect([...wire.middlewares].map((key) => key.key)).toEqual(
      [...standard.middlewares].map((key) => key.key),
    );
  });

  it("threads through Endpoint.resource's per-endpoint get/list/create/update config", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article, {
        relationships: false,
        endpoints: {
          get: { success: WireDocument },
          list: { success: WireCollection },
          create: { success: WireDocument },
          update: { success: WireDocument },
        },
      }).map((endpoint) => [endpoint.identifier, endpoint]),
    );

    Array.forEach(["get", "create", "update"], (name) => {
      const decoded = Schema.decodeSync(successSchemaOf(named(byName, name)))({
        data: wireArticle,
      });
      expect(decoded).toHaveProperty(
        ["data", "links", "self"],
        "https://api.example.com/articles/1",
      );
    });
    const listed = Schema.decodeSync(successSchemaOf(named(byName, "list")))({
      data: [wireArticle],
    });
    expect(listed).toHaveProperty(
      ["data", 0, "links", "self"],
      "https://api.example.com/articles/1",
    );
  });

  it("leaves Endpoint.resource's documents at the resource's own when no override is given (regression)", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article, { relationships: false }).map((endpoint) => [
        endpoint.identifier,
        endpoint,
      ]),
    );

    Array.forEach(["get", "create", "update"], (name) => {
      const decoded = Schema.decodeSync(successSchemaOf(named(byName, name)))({
        data: wireArticle,
      });
      expect(decoded).toHaveProperty(["data", "links", "self"], expect.any(URL));
    });
    const listed = Schema.decodeSync(successSchemaOf(named(byName, "list")))({
      data: [wireArticle],
    });
    expect(listed).toHaveProperty(["data", 0, "links", "self"], expect.any(URL));
  });

  it("threads through Group.resource, typed end to end", () => {
    const group = Group.resource(Article, {
      relationships: false,
      endpoints: {
        get: { success: WireDocument },
        list: { success: WireCollection },
        create: false,
        update: false,
        delete: false,
      },
    });
    expectTypeOf<HttpApiEndpoint.Success<typeof group.endpoints.get>["Type"]>().toEqualTypeOf<
      typeof WireDocument.Type
    >();
    expectTypeOf<HttpApiEndpoint.Success<typeof group.endpoints.list>["Type"]>().toEqualTypeOf<
      typeof WireCollection.Type
    >();
  });
});

describe("HTTP round-trip with a wire success document", () => {
  const WireArticle = Schema.Struct({
    ...Article.fields,
    links: Schema.optionalKey(Schema.Struct({ self: Schema.optionalKey(Schema.String) })),
  });
  const WireDocument = Document.DataDocument(WireArticle);
  const WireCollection = Document.CollectionDocument(WireArticle, {
    meta: Schema.Struct({ total: Schema.Int }),
  });

  const WireApi = HttpApi.make("wire-blog").add(
    Group.make(
      Article,
      Endpoint.get(Article, { success: WireDocument, error: [ArticleNotFound] }),
      Endpoint.list(Article, { page: Query.Page.Offset, success: WireCollection }),
      Endpoint.create(Article, { success: WireDocument }),
    ),
  );

  // The assembler: every link stringified before the document leaves the server.
  const assemble = (article: typeof Article.Type) => ({
    ...article,
    links: { self: `https://api.example.com/articles/${article.id}` },
  });

  const WireLive = HttpApiBuilder.group(WireApi, "articles", (handlers) =>
    handlers
      .handle("get", ({ params }) =>
        loadArticle(params.id).pipe(Effect.map((value) => ({ data: assemble(value) }))),
      )
      .handle("list", ({ query }) =>
        Effect.succeed({
          data: [assemble(sampleArticle)],
          meta: { total: 1 },
          // the document envelope is untouched, so the pagination helpers still apply
          links: Handlers.offsetPaginationLinks("/articles", query.page ?? {}, 1),
        }),
      )
      .handle("create", () => Effect.succeed({ data: assemble(sampleArticle) })),
  );

  const providedWireLive = Layer.provideMerge(
    WireLive,
    Layer.merge(Middleware.layer, layerPlatform),
  );
  const run = <A, E>(
    effect: Effect.Effect<A, E, Layer.Success<typeof providedWireLive> | Scope.Scope>,
  ): Effect.Effect<A, E, Layer.Success<typeof providedWireLive>> => Effect.scoped(effect);

  it.layer(providedWireLive, { buildPerTest: true })((it) => {
    it.effect("answers `get` with the wire document — links.self is a string on the client", () =>
      Effect.gen(function* () {
        const result = yield* run(
          Effect.gen(function* () {
            const client = yield* HttpApiTest.groups(WireApi, ["articles"]);
            return yield* client.articles.get({ params: { id: Article.Id.make("1") }, query: {} });
          }),
        );

        expect(result.data).toMatchObject({ type: "articles", id: "1" });
        expect(result.data.links?.self).toBe("https://api.example.com/articles/1");
        expectTypeOf(result.data.links?.self).toEqualTypeOf<
          Schema.optional<Schema.String>["Type"]
        >();
      }),
    );

    it.effect("answers `list` with the wire collection, pagination links included", () =>
      Effect.gen(function* () {
        const result = yield* run(
          Effect.gen(function* () {
            const client = yield* HttpApiTest.groups(WireApi, ["articles"]);
            return yield* client.articles.list({ query: { page: { offset: 0, limit: 10 } } });
          }),
        );

        expect(result.data[0]?.links?.self).toBe("https://api.example.com/articles/1");
        expect(result.meta).toEqual({ total: 1 });
        expect(result.links?.first).toBe("/articles?page[offset]=0&page[limit]=10");
        expect(result.links?.next).toBeNull();
      }),
    );

    it.effect("answers `create` with the wire document, still at 201", () =>
      Effect.gen(function* () {
        const result = yield* run(
          Effect.gen(function* () {
            const client = yield* HttpApiTest.groups(WireApi, ["articles"]);
            return yield* client.articles.create({
              payload: {
                data: {
                  type: "articles",
                  attributes: {
                    title: "Hello",
                    body: "World",
                    createdAt: at("2024-01-01T00:00:00.000Z"),
                  },
                },
              },
            });
          }),
        );

        expect(result.data.links?.self).toBe("https://api.example.com/articles/1");
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Write status override (Endpoint.create / Endpoint.update)
// ---------------------------------------------------------------------------

describe("Endpoint.create / Endpoint.update status override", () => {
  // A status is invisible in the decoded schema, so the assertions are on the
  // wire — what a real web handler actually answers.
  const request = async (
    api: HttpApi.Constraint,
    live: LiveGroup,
    method: string,
    url: string,
    body: Schema.Json,
  ) => {
    const { dispose, handler } = serve(api, live, Middleware.layer);
    onTestFinished(() => dispose());
    const response = await handler(
      new Request(url, {
        method,
        headers: { "content-type": MEDIA_TYPE },
        body: stringify(body),
      }),
    );
    return {
      status: response.status,
      contentType: response.headers.get("content-type"),
      body: await response.json(),
    };
  };

  const createBody = {
    data: {
      type: "articles",
      attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
    },
  };
  const updateBody = { data: { type: "articles", id: "1", attributes: { title: "Hello" } } };

  // Every case below is the same two endpoints, differing only in the options
  // under test; the handlers answer the resource document regardless.
  interface WriteOptions {
    readonly success?: Schema.Top;
    readonly status?: number;
  }

  const writesApi = (
    name: string,
    ...endpoints: readonly [HttpApiEndpoint.Top, ...ReadonlyArray<HttpApiEndpoint.Top>]
  ) => HttpApi.make(name).add(Group.make(Article, ...endpoints));

  const writesLive = (api: HttpApi.Constraint): LiveGroup =>
    liveGroup(api, "articles", {
      create: () => Effect.succeed({ data: sampleArticle }),
      update: () => Effect.succeed({ data: sampleArticle }),
    });

  const roundTrip = async (createOptions?: WriteOptions, updateOptions?: WriteOptions) => {
    const api = writesApi(
      `writes-${stringify(createOptions ?? {})}-${stringify(updateOptions ?? {})}`,
      Endpoint.create(Article, createOptions),
      Endpoint.update(Article, updateOptions),
    );
    const live = writesLive(api);
    return {
      created: await request(api, live, "POST", "http://localhost/articles", createBody),
      updated: await request(api, live, "PATCH", "http://localhost/articles/1", updateBody),
    };
  };

  it("answers 201 on create and 200 on update when no status is given (regression: unchanged defaults)", async () => {
    const { created, updated } = await roundTrip();
    expect(created.status).toBe(201);
    expect(updated.status).toBe(200);
    expect(created.body.data).toMatchObject({ type: "articles", id: "1" });
  });

  it("keeps those defaults when only `success` is overridden (regression)", async () => {
    const WireDocument = Document.DataDocument(
      Schema.Struct({
        ...Article.fields,
        links: Schema.optionalKey(Schema.Struct({ self: Schema.optionalKey(Schema.String) })),
      }),
    );
    const { created, updated } = await roundTrip(
      { success: WireDocument },
      { success: WireDocument },
    );
    expect(created.status).toBe(201);
    expect(updated.status).toBe(200);
  });

  it("answers with the supplied status instead, document and media type intact", async () => {
    const { created, updated } = await roundTrip({ status: 200 }, { status: 202 });
    expect(created.status).toBe(200);
    expect(created.contentType).toContain(MEDIA_TYPE);
    expect(created.body.data).toMatchObject({ type: "articles", id: "1" });
    expect(updated.status).toBe(202);
    expect(updated.body.data).toMatchObject({ type: "articles", id: "1" });
  });

  it("applies the status to an overridden success schema too", async () => {
    const WireDocument = Document.DataDocument(
      Schema.Struct({
        ...Article.fields,
        links: Schema.optionalKey(Schema.Struct({ self: Schema.optionalKey(Schema.String) })),
      }),
    );
    const { created } = await roundTrip({ success: WireDocument, status: 200 });
    expect(created.status).toBe(200);
  });

  it("changes only the status — name, method, path, payload and middleware are untouched", () => {
    const ok = Endpoint.create(Article, { status: 200 });
    expect([ok.identifier, ok.method, ok.path]).toEqual([
      createArticle.identifier,
      createArticle.method,
      createArticle.path,
    ]);
    expect([...ok.middlewares].map((key) => key.key)).toEqual(
      [...createArticle.middlewares].map((key) => key.key),
    );
    expectTypeOf<HttpApiEndpoint.Payload<typeof ok>["Type"]>().toEqualTypeOf<
      typeof Article.createPayload.Type
    >();
  });

  it("threads through Endpoint.resource / Group.resource's per-endpoint create/update config", async () => {
    const api = HttpApi.make("generated-ok-writes").add(
      Group.resource(Article, {
        relationships: false,
        endpoints: {
          get: false,
          list: false,
          delete: false,
          create: { status: 200 },
          update: { status: 202 },
        },
      }),
    );
    const live = writesLive(api);
    expect((await request(api, live, "POST", "http://localhost/articles", createBody)).status).toBe(
      200,
    );
    expect(
      (await request(api, live, "PATCH", "http://localhost/articles/1", updateBody)).status,
    ).toBe(202);
  });

  it("leaves Endpoint.resource's create at 201 and update at 200 when no override is given (regression)", async () => {
    const api = HttpApi.make("generated-default-writes").add(
      Group.resource(Article, {
        relationships: false,
        endpoints: { get: false, list: false, delete: false },
      }),
    );
    const live = writesLive(api);
    expect((await request(api, live, "POST", "http://localhost/articles", createBody)).status).toBe(
      201,
    );
    expect(
      (await request(api, live, "PATCH", "http://localhost/articles/1", updateBody)).status,
    ).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Payload media type (Endpoint.create / Endpoint.update)
// ---------------------------------------------------------------------------

describe("Endpoint.create / Endpoint.update payload media type", () => {
  // The router matches a request's `Content-Type` against the payload's
  // registration and answers 415 on a mismatch, so the only honest assertion is
  // a real request at each label.
  const post = async (api: HttpApi.Constraint, live: LiveGroup, contentType: string) => {
    // the host negotiated §6 upstream; the package's own §5 check would
    // otherwise reject exactly the request this option exists to admit
    const { dispose, handler } = serve(api, live, Middleware.layerHostNegotiated);
    onTestFinished(() => dispose());
    const response = await handler(
      new Request("http://localhost/articles", {
        method: "POST",
        headers: { "content-type": contentType },
        body: stringify({
          title: "Hello",
          body: "World",
          createdAt: "2024-01-01T00:00:00.000Z",
        }),
      }),
    );
    return { status: response.status, body: await response.text() };
  };

  const apiWith = (name: string, options: { readonly payloadMediaType?: string }) => {
    const api = HttpApi.make(name).add(
      Group.make(Article, Endpoint.create(Article, { payload: Article.createInput, ...options })),
    );
    const live = liveGroup(api, "articles", {
      create: () => Effect.succeed({ data: sampleArticle }),
    });
    return { api, live };
  };

  it("registers the payload as application/vnd.api+json by default (regression: unchanged)", async () => {
    const { api, live } = apiWith("default-media-blog", {});
    expect((await post(api, live, MEDIA_TYPE)).status).toBe(201);
    // …and the router rejects anything else, which is the behaviour the option exists to escape
    expect((await post(api, live, "application/json")).status).toBe(415);
  });

  it("registers the payload as the supplied media type instead", async () => {
    const { api, live } = apiWith("plain-media-blog", { payloadMediaType: "application/json" });
    const accepted = await post(api, live, "application/json");
    expect(accepted.status).toBe(201);
    expect(parse(accepted.body)).toMatchObject({ data: { type: "articles", id: "1" } });
    // the registration moved rather than widened: the JSON:API label is now the mismatch
    expect((await post(api, live, MEDIA_TYPE)).status).toBe(415);
  });

  it("leaves the response media type alone — only the request registration moves", async () => {
    const api = HttpApi.make("plain-request-jsonapi-response").add(
      Group.make(Article, Endpoint.create(Article, { payloadMediaType: "application/json" })),
    );
    const live = liveGroup(api, "articles", {
      create: () => Effect.succeed({ data: sampleArticle }),
    });
    const { dispose, handler } = serve(api, live, Middleware.layerHostNegotiated);
    onTestFinished(() => dispose());
    const response = await handler(
      new Request("http://localhost/articles", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stringify({
          data: {
            type: "articles",
            attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
          },
        }),
      }),
    );
    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toContain(MEDIA_TYPE);
  });

  it("changes neither the payload schema nor anything else about the endpoint", () => {
    const plain = Endpoint.create(Article, { payloadMediaType: "application/json" });
    expectTypeOf<HttpApiEndpoint.Payload<typeof plain>["Type"]>().toEqualTypeOf<
      typeof Article.createPayload.Type
    >();
    expect([plain.identifier, plain.method, plain.path]).toEqual([
      createArticle.identifier,
      createArticle.method,
      createArticle.path,
    ]);
    expect([...plain.middlewares].map((key) => key.key)).toEqual(
      [...createArticle.middlewares].map((key) => key.key),
    );
  });

  it("threads through Endpoint.resource / Group.resource's per-endpoint create/update config", async () => {
    const api = HttpApi.make("generated-plain-media").add(
      Group.resource(Article, {
        relationships: false,
        endpoints: {
          get: false,
          list: false,
          delete: false,
          create: { payload: Article.createInput, payloadMediaType: "application/json" },
          update: { payload: Article.updateInput, payloadMediaType: "application/json" },
        },
      }),
    );
    const live = liveGroup(api, "articles", {
      create: () => Effect.succeed({ data: sampleArticle }),
      update: () => Effect.succeed({ data: sampleArticle }),
    });
    expect((await post(api, live, "application/json")).status).toBe(201);
    expect((await post(api, live, MEDIA_TYPE)).status).toBe(415);
  });

  it("leaves Endpoint.resource's writes on the JSON:API media type when no override is given (regression)", async () => {
    const api = HttpApi.make("generated-default-media").add(
      Group.resource(Article, {
        relationships: false,
        endpoints: {
          get: false,
          list: false,
          delete: false,
          create: { payload: Article.createInput },
        },
      }),
    );
    const live = liveGroup(api, "articles", {
      create: () => Effect.succeed({ data: sampleArticle }),
      update: () => Effect.succeed({ data: sampleArticle }),
    });
    expect((await post(api, live, MEDIA_TYPE)).status).toBe(201);
    expect((await post(api, live, "application/json")).status).toBe(415);
  });
});

// ---------------------------------------------------------------------------
// Query override (Endpoint.get)
// ---------------------------------------------------------------------------

describe("Endpoint.get query override", () => {
  // A read contract of the api's own: a flag JSON:API has no query family for,
  // alongside an `include` grammar the api owns rather than derives.
  const FlatGetQuery = Schema.Struct({
    include: Schema.optionalKey(Schema.String),
    includeDeleted: Schema.optionalKey(Schema.Literals(["true", "false"])),
  });

  const queryOf = (
    endpoint: Pick<HttpApiEndpoint.Top, "query">,
  ): Schema.Codec<unknown, unknown> => {
    const schema = endpoint.query;

    assert(isCodec(schema));

    return schema;
  };

  it("composes the query from the feature options when none is given (regression: unchanged default)", () => {
    const endpoint = Endpoint.get(Article, { include: true, fields: true });
    expect(
      Schema.decodeSync(queryOf(endpoint))({
        include: "author",
        "fields[articles]": "title",
      }),
    ).toEqual({
      include: ["author"],
      fields: { articles: ["title"] },
    });
  });

  it("replaces the whole composition when `query` is supplied", () => {
    const endpoint = Endpoint.get(Article, { query: FlatGetQuery });
    expect(
      Schema.decodeSync(queryOf(endpoint))({ include: "author", includeDeleted: "true" }),
    ).toEqual({
      include: "author",
      includeDeleted: "true",
    });
  });

  it("ignores the feature options once `query` is supplied", () => {
    const endpoint = Endpoint.get(Article, { include: true, fields: true, query: FlatGetQuery });
    expect(() =>
      Schema.decodeSync(queryOf(endpoint))(
        { "fields[articles]": "title" },
        { onExcessProperty: "error" },
      ),
    ).toThrow();
  });

  it("changes only the query — name, method, path, params, success and middleware are untouched", () => {
    const flat = Endpoint.get(Article, { query: FlatGetQuery });
    const composed = Endpoint.get(Article);
    expect([flat.identifier, flat.method, flat.path]).toEqual([
      composed.identifier,
      composed.method,
      composed.path,
    ]);
    expect([...flat.middlewares].map((key) => key.key)).toEqual(
      [...composed.middlewares].map((key) => key.key),
    );
    expectTypeOf<HttpApiEndpoint.Success<typeof flat>["Type"]>().toEqualTypeOf<
      HttpApiEndpoint.Success<typeof composed>["Type"]
    >();
  });

  it("types the overridden query as the supplied schema", () => {
    const flat = Endpoint.get(Article, { query: FlatGetQuery });
    expectTypeOf<HttpApiEndpoint.Query<typeof flat>["Type"]>().toEqualTypeOf<
      typeof FlatGetQuery.Type
    >();

    const composed = Endpoint.get(Article, { include: true });
    expectTypeOf<HttpApiEndpoint.Query<typeof composed>["Type"]>().toEqualTypeOf<{
      readonly include?: ReadonlyArray<"author" | "comments" | "comments.author">;
    }>();
  });

  it("threads through Endpoint.resource's per-endpoint get config", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article, {
        relationships: false,
        endpoints: { get: { query: FlatGetQuery } },
      }).map((endpoint) => [endpoint.identifier, endpoint]),
    );
    expect(Schema.decodeSync(queryOf(named(byName, "get")))({ includeDeleted: "true" })).toEqual({
      includeDeleted: "true",
    });
  });

  it("leaves Endpoint.resource's get query package-composed when no override is given (regression)", () => {
    const byName = Record.fromEntries(
      Endpoint.resource(Article, { relationships: false }).map((endpoint) => [
        endpoint.identifier,
        endpoint,
      ]),
    );
    expect(Schema.decodeSync(queryOf(named(byName, "get")))({ include: "author" })).toEqual({
      include: ["author"],
    });
  });

  it("threads through Group.resource, typed end to end", () => {
    const group = Group.resource(Article, {
      relationships: false,
      endpoints: {
        list: false,
        create: false,
        update: false,
        delete: false,
        get: { query: FlatGetQuery },
      },
    });
    expectTypeOf<HttpApiEndpoint.Query<typeof group.endpoints.get>["Type"]>().toEqualTypeOf<
      typeof FlatGetQuery.Type
    >();
  });
});

describe("HTTP round-trip with repeated ?include= keys", () => {
  const IncludeApi = HttpApi.make("repeated-include-blog").add(
    Group.make(Article, Endpoint.get(Article, { include: true, error: [ArticleNotFound] })),
  );

  const IncludeLive = HttpApiBuilder.group(IncludeApi, "articles", (handlers) =>
    handlers.handle("get", ({ query }) =>
      Effect.succeed({
        data: sampleArticle,
        meta: { requested: (query.include ?? []).join("|") },
      }),
    ),
  );

  const request = async (url: string) => {
    const appLayer = HttpApiBuilder.layer(IncludeApi).pipe(
      Layer.provide(IncludeLive),
      Layer.provide(Middleware.layer),
      Layer.provide(layerPlatform),
    );
    const { dispose, handler } = HttpRouter.toWebHandler(appLayer);
    onTestFinished(() => dispose());
    const response = await handler(new Request(url, { headers: { accept: MEDIA_TYPE } }));
    return { status: response.status, body: await response.json() };
  };

  it("serves 200 for the comma grammar (regression: unchanged)", async () => {
    const response = await request("http://localhost/articles/1?include=author,comments");
    expect(response.status).toBe(200);
    expect(response.body.meta.requested).toBe("author|comments");
  });

  it("serves 200 for the repeated-key spelling, decoding to the same set", async () => {
    const response = await request("http://localhost/articles/1?include=author&include=comments");
    expect(response.status).toBe(200);
    expect(response.body.meta.requested).toBe("author|comments");
  });

  it("still answers 400 for an unknown path in either spelling", async () => {
    expect((await request("http://localhost/articles/1?include=nope")).status).toBe(400);
    expect((await request("http://localhost/articles/1?include=author&include=nope")).status).toBe(
      400,
    );
  });

  it("names the parameter and publishes the includable paths on the 400", async () => {
    const response = await request("http://localhost/articles/1?include=author.nope");
    expect(response.status).toBe(400);
    expect(response.body.errors).toHaveLength(1);
    expect(response.body.errors[0]).toMatchObject({
      status: "400",
      source: { parameter: "include" },
      meta: { includablePaths: expect.arrayContaining(["author", "comments", "comments.author"]) },
    });
  });
});

// ---------------------------------------------------------------------------
// Injected id schemas
// ---------------------------------------------------------------------------

describe("Endpoint constructors with an injected id schema", () => {
  // The consumer's own id vocabulary — here a hierarchical multi-brand, the
  // case `Resource.make`'s `id` option was added for.
  const AccountId = Schema.String.pipe(Schema.brand("AccountId"));
  const LineId = Schema.String.pipe(Schema.brand("AccountId"), Schema.brand("LineId"));
  const InvoiceId = Schema.String.pipe(Schema.brand("AccountId"), Schema.brand("InvoiceId"));

  const Account = Resource("accounts", {
    id: AccountId,
    attributes: { name: Schema.NonEmptyString },
  });
  const Line = Resource("lines", {
    id: LineId,
    attributes: { amount: Schema.Finite },
  });
  const Invoice = Resource("invoices", {
    id: InvoiceId,
    attributes: { total: Schema.Finite },
    relationships: {
      account: Relationship.one(() => Account, { writable: true }),
      lines: Relationship.many(() => Line),
    },
  });

  // The assertions below are the point of the suite: each constructor is
  // called with `Invoice` *uncast*, so every one of these lines is itself a
  // compile-time test that the resource is assignable.
  it("takes a custom-id resource uncast, threading the brand into the :id param", () => {
    const get = Endpoint.get(Invoice);
    const update = Endpoint.update(Invoice);
    const del = Endpoint.delete(Invoice);

    expectTypeOf<HttpApiEndpoint.Params<typeof get>["Type"]["id"]>().toEqualTypeOf<
      typeof InvoiceId.Type
    >();
    expectTypeOf<HttpApiEndpoint.Params<typeof update>["Type"]["id"]>().toEqualTypeOf<
      typeof InvoiceId.Type
    >();
    expectTypeOf<HttpApiEndpoint.Params<typeof del>["Type"]["id"]>().toEqualTypeOf<
      typeof InvoiceId.Type
    >();

    // …and the paths are the conventional ones, unchanged by the injection.
    expect([get.path, update.path, del.path]).toEqual([
      "/invoices/:id",
      "/invoices/:id",
      "/invoices/:id",
    ]);
  });

  it("threads the brand into the default success documents", () => {
    const get = Endpoint.get(Invoice);
    const list = Endpoint.list(Invoice);
    const create = Endpoint.create(Invoice);
    const update = Endpoint.update(Invoice);

    expectTypeOf<HttpApiEndpoint.Success<typeof get>["Type"]["data"]["id"]>().toEqualTypeOf<
      typeof InvoiceId.Type
    >();
    expectTypeOf<
      HttpApiEndpoint.Success<typeof list>["Type"]["data"][number]["id"]
    >().toEqualTypeOf<typeof InvoiceId.Type>();
    expectTypeOf<HttpApiEndpoint.Success<typeof create>["Type"]["data"]["id"]>().toEqualTypeOf<
      typeof InvoiceId.Type
    >();
    expectTypeOf<HttpApiEndpoint.Payload<typeof update>["Type"]["data"]["id"]>().toEqualTypeOf<
      typeof InvoiceId.Type
    >();
  });

  it("takes a custom-id resource on the relationship constructors", () => {
    const related = Endpoint.related(Invoice, "lines");
    const linkage = Endpoint.getRelationship(Invoice, "account");
    const replace = Endpoint.updateRelationship(Invoice, "account");
    const add = Endpoint.addRelationship(Invoice, "lines");
    const remove = Endpoint.removeRelationship(Invoice, "lines");

    expectTypeOf<HttpApiEndpoint.Params<typeof related>["Type"]["id"]>().toEqualTypeOf<
      typeof InvoiceId.Type
    >();
    expectTypeOf<HttpApiEndpoint.Params<typeof linkage>["Type"]["id"]>().toEqualTypeOf<
      typeof InvoiceId.Type
    >();
    expectTypeOf<HttpApiEndpoint.Params<typeof replace>["Type"]["id"]>().toEqualTypeOf<
      typeof InvoiceId.Type
    >();
    expectTypeOf<HttpApiEndpoint.Params<typeof add>["Type"]["id"]>().toEqualTypeOf<
      typeof InvoiceId.Type
    >();
    expectTypeOf<HttpApiEndpoint.Params<typeof remove>["Type"]["id"]>().toEqualTypeOf<
      typeof InvoiceId.Type
    >();
    // the linkage they carry is the *target's* id, threaded the same way
    expectTypeOf<HttpApiEndpoint.Success<typeof linkage>["Type"]["data"]["id"]>().toEqualTypeOf<
      typeof AccountId.Type
    >();
  });

  it("takes a custom-id resource on Endpoint.resource / Group.resource", () => {
    const endpoints = Endpoint.resource(Invoice);
    const group = Group.resource(Invoice);

    expect(endpoints.map((endpoint) => endpoint.identifier)).toContain("get");
    expectTypeOf<HttpApiEndpoint.Params<typeof group.endpoints.get>["Type"]["id"]>().toEqualTypeOf<
      typeof InvoiceId.Type
    >();
    expectTypeOf<
      HttpApiEndpoint.Success<typeof group.endpoints.list>["Type"]["data"][number]["id"]
    >().toEqualTypeOf<typeof InvoiceId.Type>();
  });

  it("still infers the derived id when none is injected (no breaking change)", () => {
    const get = Endpoint.get(Article);
    const group = Group.resource(Article, { relationships: false });

    expectTypeOf<HttpApiEndpoint.Params<typeof get>["Type"]["id"]>().toEqualTypeOf<
      typeof Article.Id.Type
    >();
    expectTypeOf<HttpApiEndpoint.Success<typeof get>["Type"]["data"]["id"]>().toEqualTypeOf<
      typeof Article.Id.Type
    >();
    expectTypeOf<
      HttpApiEndpoint.Params<typeof group.endpoints.update>["Type"]["id"]
    >().toEqualTypeOf<typeof Article.Id.Type>();
  });

  it("routes and decodes the branded :id exactly as the derived one does", async () => {
    const InvoiceApi = HttpApi.make("invoices-api").add(
      Group.resource(Invoice, { relationships: false }),
    );
    const firstInvoiceId = Invoice.Id.make("1");
    const InvoiceLive = HttpApiBuilder.group(InvoiceApi, "invoices", (handlers) =>
      handlers
        .handle("get", ({ params }) =>
          Effect.succeed({
            data: { type: "invoices", id: params.id, attributes: { total: 10 } },
          }),
        )
        .handle("list", () => Effect.succeed({ data: [] }))
        .handle("create", () =>
          Effect.succeed({
            data: { type: "invoices", id: firstInvoiceId, attributes: { total: 1 } },
          }),
        )
        .handle("update", () =>
          Effect.succeed({
            data: { type: "invoices", id: firstInvoiceId, attributes: { total: 1 } },
          }),
        )
        .handle("delete", () => Effect.void),
    );

    const appLayer = HttpApiBuilder.layer(InvoiceApi).pipe(
      Layer.provide(InvoiceLive),
      Layer.provide(Middleware.layer),
      Layer.provide(layerPlatform),
    );
    const { dispose, handler } = HttpRouter.toWebHandler(appLayer);
    onTestFinished(() => dispose());
    const response = await handler(
      new Request("http://localhost/invoices/inv_1", { headers: { accept: MEDIA_TYPE } }),
    );
    expect(response.status).toBe(200);
    expect((await response.json()).data.id).toBe("inv_1");
  });
});
