import { describe, expect, onTestFinished } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder, OpenApi } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as JsonApiConfig from "./JsonApiConfig.js";
import * as Middleware from "./Middleware.js";
import * as Query from "./Query.js";
import * as Relationship from "./Relationship.js";
import { make as Resource } from "./Resource.js";
import * as ResourceService from "./ResourceService.js";
import { layerPlatform } from "./Registry.js";
import { parse } from "./internal/json.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Tag = Resource("tags", { attributes: { name: Schema.String } });
const Comment = Resource("comments", { attributes: { body: Schema.String } });
const Article = Resource("articles", {
  attributes: { title: Schema.String, rev: Schema.String },
  relationships: {
    comments: Relationship.paginated(() => Comment, { countable: true }),
    tags: Relationship.many(() => Tag, {
      countable: "total",
      meta: Schema.Struct({ source: Schema.String }),
    }),
    drafts: Relationship.paginated(() => Comment),
  },
  version: { attribute: "rev" },
});

class NotFound extends ApiError.make<NotFound>()("NotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}
const error = [NotFound, ApiError.DuplicateId] as const;

const Api = HttpApi.make("blog")
  .add(
    Group.make(
      Article,
      Endpoint.get(Article, { error, withCount: true, fields: true, conditional: true }),
      Endpoint.list(Article, { error, withCount: ["comments"], page: Query.Page.Offset }),
      Endpoint.related(Article, "comments", { error }),
      Endpoint.related(Article, "tags", { error }),
      Endpoint.related(Article, "drafts", { error }),
    ),
  )
  .add(
    Group.make(
      Comment,
      Endpoint.list(Comment, {
        error,
        withCount: { parameter: "with-totals" },
      }),
    ),
  );

const notFound = (id: string): NotFound | ApiError.DuplicateId => new NotFound({ id });
const conflict = (id: string) => new ApiError.DuplicateId({ id });
const tag = (id: string) => Tag.make({ id: Tag.Id.make(id), attributes: { name: id } });
const article = (id: string, tags: ReadonlyArray<string>) =>
  Article.make({
    id: Article.Id.make(id),
    attributes: { title: `Article ${id}`, rev: "1" },
    relationships: {
      comments: { links: { related: `/articles/${id}/comments` } },
      tags: {
        data: tags.map((name) => Tag.ref(Tag.Id.make(name))),
        meta: { source: "editors" },
      },
      drafts: { links: { related: `/articles/${id}/drafts` } },
    },
  });

// The api over an in-memory store whose articles have the comments `sizes`
// says, recording each call to `count`.
const serve = (sizes: { readonly [id: string]: number }) => {
  const calls: Array<readonly [ids: ReadonlyArray<string>, relationship: string]> = [];
  const articles = Effect.map(
    ResourceService.memory(Article, {
      notFound,
      conflict,
      initial: [article("1", ["a", "b"]), article("2", [])],
    }),
    (service) => ({
      ...service,
      related: () => Effect.succeed({ items: [], total: 7 }),
      count: (ids: ReadonlyArray<string>, relationship: string) => {
        calls.push([ids, relationship]);
        return relationship === "comments"
          ? Effect.succeed(sizes)
          : service.count(ids, relationship);
      },
    }),
  );
  const tags = ResourceService.memory(Tag, {
    notFound,
    conflict,
    initial: [tag("a"), tag("b")],
  });
  const app = Layer.unwrap(
    Effect.map(tags, (service) =>
      HttpApiBuilder.layer(Api).pipe(
        Layer.provide(
          ResourceService.layer(Api, "articles", Article, articles, {
            include: { tags: ResourceService.includeTarget(service) },
          }),
        ),
        Layer.provide(
          ResourceService.layer(
            Api,
            "comments",
            Comment,
            ResourceService.memory(Comment, { notFound, conflict }),
          ),
        ),
      ),
    ),
  ).pipe(
    Layer.provide(Middleware.layer),
    Layer.provide(JsonApiConfig.layer({ conditionalRequests: { validators: "version" } })),
    Layer.provide(layerPlatform),
  );
  const { dispose, handler } = HttpRouter.toWebHandler(app);
  onTestFinished(() => dispose());
  const get = async (path: string, headers: Record<string, string> = {}) => {
    const response = await handler(
      new Request(`http://localhost${path}`, { headers: { accept: MEDIA_TYPE, ...headers } }),
    );
    const text = await response.text();
    return {
      status: response.status,
      etag: response.headers.get("etag") ?? "",
      body: text === "" ? null : parse(text),
    };
  };
  return { calls, get };
};

describe("?withCount=", () => {
  it("counts a page's resources with one call per relationship, zero where the service has none", async () => {
    const { calls, get } = serve({ "1": 3 });
    const { body, status } = await get("/articles?withCount=comments&page[limit]=10");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      data: [
        { id: "1", relationships: { comments: { meta: { count: 3 } } } },
        { id: "2", relationships: { comments: { meta: { count: 0 } } } },
      ],
      links: { self: expect.stringContaining("withCount=comments") },
    });
    expect(calls).toEqual([[["1", "2"], "comments"]]);
  });

  it("counts only what the request names, under the declared key and beside the relationship's own meta", async () => {
    const { calls, get } = serve({ "1": 3 });
    const { body } = await get("/articles/1?withCount=tags");
    expect(body).toMatchObject({
      data: {
        relationships: {
          tags: { meta: { source: "editors", total: 2 } },
          comments: { links: { related: "/articles/1/comments" } },
        },
      },
    });
    expect(body).not.toHaveProperty("data.relationships.comments.meta");
    await get("/articles/1");
    expect(calls).toEqual([[["1"], "tags"]]);
  });

  it("answers a relationship that isn't countable, or isn't allowed, with the ones that are", async () => {
    const { get } = serve({});
    expect(await get("/articles/1?withCount=drafts")).toMatchObject({
      status: 400,
      body: {
        errors: [
          {
            source: { parameter: "withCount" },
            meta: { countableRelationships: ["comments", "tags"] },
          },
        ],
      },
    });
    expect(await get("/articles?withCount=tags")).toMatchObject({
      status: 400,
      body: { errors: [{ meta: { countableRelationships: ["comments"] } }] },
    });
  });

  it("names a renamed parameter in the refusal of a resource with nothing to count", async () => {
    const { get } = serve({});
    expect(await get("/comments?with-totals=author")).toMatchObject({
      status: 400,
      body: { errors: [{ source: { parameter: "with-totals" } }] },
    });
  });

  it("covers the counts with the version validator", async () => {
    const before = await serve({ "1": 3 }).get("/articles/1?withCount=comments");
    const plain = await serve({ "1": 3 }).get("/articles/1");
    const { get } = serve({ "1": 4 });
    const revalidate = (path: string, etag: string) => get(path, { "if-none-match": etag });
    expect((await revalidate("/articles/1?withCount=comments", before.etag)).status).toBe(200);
    expect((await revalidate("/articles/1?withCount=tags", plain.etag)).status).toBe(200);
    expect((await revalidate("/articles/1", plain.etag)).status).toBe(304);
    const again = await serve({ "1": 3 }).get("/articles/1?withCount=comments", {
      "if-none-match": before.etag,
    });
    expect(again.status).toBe(304);
  });

  it("documents the parameter with the relationships it admits", () => {
    const parameters = OpenApi.fromApi(Api).paths["/articles"]?.get?.parameters;
    expect(parameters).toContainEqual(
      expect.objectContaining({
        name: "withCount",
        schema: { type: "array", items: { type: "string", enum: ["comments"] } },
      }),
    );
  });

  it.effect("needs the service's `count` when an endpoint can ask for one", () =>
    Effect.gen(function* () {
      const { count: _count, ...service } = yield* ResourceService.memory(Article, {
        notFound,
        conflict,
      });
      const exit = yield* Effect.exit(
        Effect.scoped(
          Layer.build(
            ResourceService.layer(Api, "articles", Article, service).pipe(
              Layer.provide(layerPlatform),
            ),
          ),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toContain("needs the service's `count`");
    }),
  );
});

describe("a countable relationship's related collection", () => {
  it("has the relationship's size in its top-level meta", async () => {
    const { calls, get } = serve({});
    expect((await get("/articles/1/comments")).body).toMatchObject({ meta: { count: 7 } });
    expect((await get("/articles/1/tags")).body).toMatchObject({ meta: { total: 2 } });
    expect((await get("/articles/1/drafts")).body).not.toHaveProperty("meta");
    expect(calls).toEqual([]);
  });
});

describe("Query.schema's withCount", () => {
  const query = Query.schema(Article, { include: true, withCount: true });

  it("round-trips either spelling to one canonical parameter", () => {
    const decoded = Schema.decodeSync(query)({
      withCount: ["comments", "tags"],
      include: "tags",
    });
    expect(decoded).toEqual({ include: ["tags"], withCount: ["comments", "tags"] });
    expect(Query.canonicalPairs(query)(decoded)).toEqual([
      ["include", "tags"],
      ["withCount", "comments,tags"],
    ]);
  });

  it("refuses a parameter name JSON:API reserves, and a relationship that isn't countable", () => {
    const parameter = (name: string) => () =>
      Query.schema(Article, { withCount: { parameter: name } });
    expect(parameter("count")).toThrow(/other than a-z/);
    expect(parameter("with[count]")).toThrow(/no bracket/);
    const names: ReadonlyArray<string> = ["drafts"];
    expect(() =>
      Query.schema(Article, {
        // @ts-expect-error: `drafts` isn't declared `countable`
        withCount: names,
      }),
    ).toThrow(/"drafts"/);
  });
});

describe("Relationship countable", () => {
  it("refuses an empty key, and a `meta` it can't add a member to", () => {
    expect(() => Relationship.many(() => Tag, { countable: "" })).toThrow(/empty/);
    expect(() =>
      Relationship.toMany(() => Tag, {
        countable: true,
        meta: Schema.Record(Schema.String, Schema.String),
      }),
    ).toThrow(/must be a `Schema.Struct`/);
  });

  it("keeps a `meta` that already declares the member", () => {
    const meta = Schema.Struct({ count: Schema.String });
    expect(Relationship.many(() => Tag, { countable: true, meta }).meta).toBe(meta);
  });
});
