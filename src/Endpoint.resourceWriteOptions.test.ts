/**
 * The per-endpoint write options `Endpoint.resource` / `Group.resource` thread
 * into what they generate: `create`'s `clientId`, and each relationship's
 * `update` / `add` / `remove` config. The handlers below type-check only if
 * the generated endpoints' types follow those options.
 */
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiSchema } from "effect/http-api";
import * as Document from "./Document.js";
import * as Group from "./Group.js";
import * as Handlers from "./Handlers.js";
import * as Idempotency from "./Idempotency.js";
import * as Middleware from "./Middleware.js";
import * as Relationship from "./Relationship.js";
import { make as Resource } from "./Resource.js";
import { layerPlatform } from "./Registry.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Person = Resource("people", { attributes: { name: Schema.String } });
const Tag = Resource("tags", { attributes: { name: Schema.String } });
const Article = Resource("articles", {
  attributes: { title: Schema.String },
  relationships: {
    author: Relationship.optional(() => Person, { writable: true }),
    tags: Relationship.many(() => Tag),
  },
});

const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const fromJson = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));

const Api = HttpApi.make("blog").add(
  Group.resource(Article, {
    endpoints: {
      get: false,
      list: false,
      update: false,
      delete: false,
      create: { clientId: "optional" },
    },
    relationships: {
      author: { update: { success: HttpApiSchema.NoContent, idempotency: true } },
      tags: {
        update: { include: true, fields: true },
        add: { success: Document.MetaDocument(Schema.Struct({ count: Schema.Int })) },
        remove: {
          success: Document.MetaDocument(Schema.Struct({ job: Schema.String })),
          status: 202,
        },
      },
    },
  }),
);

const tag = Tag.make({ id: Tag.Id.make("1"), attributes: { name: "effect" } });

const send = async (method: string, path: string, body: Schema.Json, headers = {}) => {
  let authorWrites = 0;
  const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
    handlers
      .handle("create", ({ payload }) =>
        Effect.succeed({
          data: Article.make({
            id: payload.data.id ?? Article.Id.make("1"),
            attributes: payload.data.attributes,
            relationships: { author: { data: null }, tags: { data: [] } },
          }),
        }),
      )
      .handle("author", () => Effect.succeed({ data: null }))
      .handle("tags", () => Effect.succeed({ data: [] }))
      .handle("authorRelationship", () => Effect.succeed(Handlers.linkage(null)))
      .handle("tagsRelationship", () => Effect.succeed(Handlers.linkage([])))
      .handle("updateAuthorRelationship", () =>
        Effect.sync(() => {
          authorWrites += 1;
        }),
      )
      .handle("updateTagsRelationship", ({ query }) =>
        Effect.succeed(
          Handlers.linkage([Tag.ref(tag.id)], {
            included: query.include === undefined ? [] : [tag].map(Handlers.project(query.fields)),
          }),
        ),
      )
      .handle("addTagsRelationship", ({ payload }) =>
        Effect.succeed({ meta: { count: payload.data.length } }),
      )
      .handle("removeTagsRelationship", () => Effect.succeed({ meta: { job: "queued" } })),
  );
  const appLayer = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(ArticlesLive),
    Layer.provide(Middleware.layer),
    Layer.provide(Idempotency.layer()),
    Layer.provide(Idempotency.layerMemory()),
    Layer.provide(layerPlatform),
  );
  const { dispose, handler } = HttpRouter.toWebHandler(appLayer);
  onTestFinished(() => dispose());
  const once = async () => {
    const response = await handler(
      new Request(`http://localhost${path}`, {
        method,
        headers: { "content-type": MEDIA_TYPE, accept: MEDIA_TYPE, ...headers },
        body: toJson(body),
      }),
    );
    const text = await response.text();
    return { status: response.status, body: text === "" ? undefined : fromJson(text) };
  };
  const first = await once();
  return { ...first, again: once, authorWrites: () => authorWrites };
};

const tags = { data: [{ type: "tags", id: "1" }] };

describe("Group.resource's create config", () => {
  it("accepts a client-generated id under clientId", async () => {
    const response = await send("POST", "/articles", {
      data: { type: "articles", id: "abc", attributes: { title: "Hello" } },
    });
    expect(response).toMatchObject({ status: 201, body: { data: { id: "abc" } } });
  });
});

describe("Group.resource's relationship write configs", () => {
  it("answers a to-one update with its success and honours its idempotency", async () => {
    const response = await send(
      "PATCH",
      "/articles/1/relationships/author",
      { data: null },
      { "idempotency-key": "k1" },
    );
    expect(response).toMatchObject({ status: 204, body: undefined });
    expect((await response.again()).status).toBe(204);
    expect(response.authorWrites()).toBe(1);
  });

  it("takes include and fields on a to-many update", async () => {
    const response = await send(
      "PATCH",
      "/articles/1/relationships/tags?include=tags&fields[tags]=name",
      tags,
    );
    expect(response).toMatchObject({
      status: 200,
      body: { data: tags.data, included: [{ type: "tags", id: "1" }] },
    });
  });

  it("answers an add with a meta-only document", async () => {
    const response = await send("POST", "/articles/1/relationships/tags", tags);
    expect(response).toMatchObject({ status: 200, body: { meta: { count: 1 } } });
  });

  it("answers a remove at its status", async () => {
    const response = await send("DELETE", "/articles/1/relationships/tags", tags);
    expect(response).toMatchObject({ status: 202, body: { meta: { job: "queued" } } });
  });

  it("still refuses include on a write that does not declare it", async () => {
    const response = await send("POST", "/articles/1/relationships/tags?include=tags", tags);
    expect(response.status).toBe(400);
  });
});
