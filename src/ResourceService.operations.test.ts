/**
 * `ResourceService.operationsLayer` implements an atomic operations endpoint
 * over the same services `ResourceService.layer` serves the REST writes
 * over: each operation runs through the member its REST write calls, with
 * lids resolved, inside the application's transaction.
 */
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiSchema } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import { stringify } from "./internal/json.js";
import { definedMember } from "./internal/members.js";
import { ATOMIC_MEDIA_TYPE, MEDIA_TYPE } from "./internal/media.js";
import * as Middleware from "./Middleware.js";
import * as Relationship from "./Relationship.js";
import { platformLayer } from "./Registry.js";
import { make as Resource } from "./Resource.js";
import * as ResourceService from "./ResourceService.js";
import type { NoMembers } from "./Document.js";

const Tag = Resource("tags", { attributes: { name: Schema.String } });
const Article = Resource("articles", {
  attributes: { title: Schema.String },
  relationships: { tags: Relationship.many(() => Tag) },
});

class NotFound extends ApiError.make<NotFound>()("NotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}
class Locked extends ApiError.make<Locked>()("Locked", { status: 423, fields: {} }) {}

const articles = Group.resource(Article, { error: [NotFound, Locked, ApiError.DuplicateId] });
const tags = Group.resource(Tag, { error: [NotFound, ApiError.DuplicateId] });
const Api = HttpApi.make("atomic")
  .add(articles)
  .add(tags)
  .add(Group.operations([articles, tags]))
  .add(
    Group.make(
      "quiet",
      Endpoint.operations([Article], {
        path: "/quiet",
        error: [NotFound, Locked, ApiError.DuplicateId],
        success: [HttpApiSchema.NoContent],
      }),
    ),
  );

class Articles extends Context.Service<
  Articles,
  ResourceService.Complete<typeof Article, NotFound | ApiError.DuplicateId>
>()("test/Articles") {}
class Tags extends Context.Service<
  Tags,
  ResourceService.Complete<typeof Tag, NotFound | ApiError.DuplicateId>
>()("test/Tags") {}

const tag = (id: string) => Tag.make({ id: Tag.Id.make(id), attributes: { name: id } });

interface Options {
  readonly transaction?: ResourceService.OperationsLayerOptions<NoMembers>["transaction"];
  readonly missingTarget?: boolean;
  // Replaces the articles service's `delete`.
  readonly remove?: (id: string) => Effect.Effect<void, Locked>;
  readonly withoutDelete?: boolean;
}

const serve = (options: Options = {}) => {
  const articleWrites = Effect.map(
    Effect.service(Articles),
    (
      service,
    ): Partial<
      ResourceService.Service<typeof Article, NotFound | Locked | ApiError.DuplicateId>
    > => {
      const { delete: remove, ...rest } = service;
      return options.withoutDelete === true ? rest : { ...rest, delete: options.remove ?? remove };
    },
  );
  const writes = [
    ResourceService.writes(Article, articleWrites),
    ResourceService.writes(Tag, Effect.service(Tags)),
  ];
  const operationsOptions = {
    ...definedMember("transaction", options.transaction),
    ...definedMember(
      "missingTarget",
      options.missingTarget === true
        ? (identifier: { readonly id: string }, pointer: string) =>
            new NotFound({ id: `${identifier.id} at ${pointer}` })
        : undefined,
    ),
  };
  const app = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(ResourceService.layer(Api, "articles", Article, Effect.service(Articles))),
    Layer.provide(ResourceService.layer(Api, "tags", Tag, Effect.service(Tags))),
    Layer.provide(ResourceService.operationsLayer(Api, "operations", writes, operationsOptions)),
    Layer.provide(ResourceService.operationsLayer(Api, "quiet", writes, operationsOptions)),
    Layer.provide(
      Layer.effect(
        Articles,
        ResourceService.memory(Article, {
          notFound: (id): NotFound | ApiError.DuplicateId => new NotFound({ id }),
          conflict: (id) => new ApiError.DuplicateId({ id }),
        }),
      ),
    ),
    Layer.provide(
      Layer.effect(
        Tags,
        ResourceService.memory(Tag, {
          notFound: (id): NotFound | ApiError.DuplicateId => new NotFound({ id }),
          conflict: (id) => new ApiError.DuplicateId({ id }),
          initial: [tag("t1"), tag("t2")],
        }),
      ),
    ),
    Layer.provide(Middleware.layer),
    Layer.provide(platformLayer),
  );
  const { dispose, handler } = HttpRouter.toWebHandler(app);
  onTestFinished(() => dispose());
  const send = async (method: string, path: string, type: string, body: Schema.Json = null) => {
    const response = await handler(
      new Request(`http://localhost${path}`, {
        method,
        headers: { accept: type, "content-type": type },
        body: body === null ? null : stringify(body),
      }),
    );
    return {
      status: response.status,
      body: response.status === 204 || response.status >= 500 ? undefined : await response.json(),
    };
  };
  return {
    operations: (operations: ReadonlyArray<Schema.Json>, path = "/operations") =>
      send("POST", path, ATOMIC_MEDIA_TYPE, { "atomic:operations": operations }),
    get: (path: string) => send("GET", path, MEDIA_TYPE),
  };
};

const addArticle = (lid: string, title: string, tagIds: ReadonlyArray<string> = []) => ({
  op: "add",
  data: {
    type: "articles",
    lid,
    attributes: { title },
    relationships: { tags: { data: tagIds.map((id) => ({ type: "tags", id })) } },
  },
});

describe("ResourceService.operationsLayer", () => {
  it("runs each operation through the service the REST group serves", async () => {
    const api = serve();
    const { status, body } = await api.operations([
      addArticle("a", "Hello", ["t1"]),
      {
        op: "add",
        ref: { type: "articles", lid: "a", relationship: "tags" },
        data: [{ type: "tags", id: "t2" }],
      },
      { op: "update", data: { type: "articles", lid: "a", attributes: { title: "Hello again" } } },
      { op: "remove", ref: { type: "tags", id: "t1" } },
    ]);
    expect(status).toBe(200);
    expect(body["atomic:results"]).toHaveLength(4);
    const id = body["atomic:results"][0].data.id;
    expect(body["atomic:results"][2].data).toMatchObject({
      id,
      attributes: { title: "Hello again" },
    });
    expect(body["atomic:results"][1]).toEqual({});
    expect(body["atomic:results"][3]).toEqual({});

    const read = await api.get(`/articles/${id}`);
    expect(read.body.data.attributes.title).toBe("Hello again");
    expect(read.body.data.relationships.tags.data).toEqual([
      { type: "tags", id: "t1" },
      { type: "tags", id: "t2" },
    ]);
    expect((await api.get("/tags/t1")).status).toBe(404);
  });

  it("resolves a lid inside an add's linkage", async () => {
    const api = serve();
    const { body } = await api.operations([
      { op: "add", data: { type: "tags", lid: "new", attributes: { name: "fresh" } } },
      {
        op: "add",
        data: {
          type: "articles",
          attributes: { title: "Tagged" },
          relationships: { tags: { data: [{ type: "tags", lid: "new" }] } },
        },
      },
    ]);
    const tagId = body["atomic:results"][0].data.id;
    expect(body["atomic:results"][1].data.relationships.tags.data).toEqual([
      { type: "tags", id: tagId },
    ]);
  });

  it("answers 400 for a lid no earlier operation assigned", async () => {
    const api = serve();
    const { status, body } = await api.operations([
      { op: "remove", ref: { type: "articles", lid: "nowhere" } },
    ]);
    expect(status).toBe(400);
    expect(body.errors[0].detail).toMatch(/lid "nowhere"/);
  });

  it("fails with the service's error, inside the transaction", async () => {
    const log: Array<string> = [];
    const api = serve({
      remove: () => Effect.fail(new Locked({})),
      transaction: (effect) =>
        effect.pipe(
          Effect.tap(() => Effect.sync(() => log.push("commit"))),
          Effect.tapError(() => Effect.sync(() => log.push("rollback"))),
        ),
    });
    const { status } = await api.operations([
      addArticle("a", "Hello"),
      { op: "remove", ref: { type: "articles", lid: "a" } },
    ]);
    expect(status).toBe(423);
    expect(log).toEqual(["rollback"]);
  });

  it("checks linkage with missingTarget, pointing at the identifier", async () => {
    const api = serve({ missingTarget: true });
    const { status, body } = await api.operations([addArticle("a", "Hello", ["t1", "absent"])]);
    expect(status).toBe(404);
    expect(body).toMatchObject({
      errors: [{ meta: { id: "absent at /atomic:operations/0/data/relationships/tags/data/1" } }],
    });
  });

  it("removes an absent member without checking it", async () => {
    const api = serve({ missingTarget: true });
    const { status } = await api.operations([
      addArticle("a", "Hello", ["t1"]),
      {
        op: "remove",
        ref: { type: "articles", lid: "a", relationship: "tags" },
        data: [{ type: "tags", id: "absent" }],
      },
    ]);
    expect(status).toBe(200);
  });

  it("answers 204 when the endpoint declares no content", async () => {
    const api = serve();
    const { status } = await api.operations([addArticle("a", "Hello")], "/quiet");
    expect(status).toBe(204);
  });

  it("dies when the service lacks the member an operation calls", async () => {
    const api = serve({ withoutDelete: true });
    const { status } = await api.operations([{ op: "remove", ref: { type: "articles", id: "1" } }]);
    expect(status).toBe(500);
  });

  it("scopes a lid by resource type: the same lid may name an article and a tag", async () => {
    const api = serve();
    const { status, body } = await api.operations([
      addArticle("shared", "Hello"),
      { op: "add", data: { type: "tags", lid: "shared", attributes: { name: "fresh" } } },
      { op: "update", data: { type: "articles", lid: "shared", attributes: { title: "Renamed" } } },
      { op: "remove", ref: { type: "tags", lid: "shared" } },
    ]);
    expect(status).toBe(200);
    const articleId = body["atomic:results"][0].data.id;
    const tagId = body["atomic:results"][1].data.id;
    // the update hit the article, not the tag: each lid resolved by (type, lid)
    expect(articleId).not.toBe(tagId);
    expect(body["atomic:results"][2].data).toMatchObject({
      id: articleId,
      attributes: { title: "Renamed" },
    });
    expect((await api.get(`/tags/${tagId}`)).status).toBe(404);
    expect((await api.get(`/articles/${articleId}`)).body.data.attributes.title).toBe("Renamed");
  });

  it("answers 400 naming /atomic:operations/N/data/lid for a duplicate lid within one type", async () => {
    const api = serve();
    const { status, body } = await api.operations([addArticle("a", "One"), addArticle("a", "Two")]);
    expect(status).toBe(400);
    expect(body.errors[0]).toMatchObject({
      status: "400",
      source: { pointer: "/atomic:operations/1/data/lid" },
    });
  });

  it("answers 400 for a lid ref whose type disagrees with the type it was created under", async () => {
    const api = serve();
    const { status, body } = await api.operations([
      addArticle("a", "Hello"),
      { op: "remove", ref: { type: "tags", lid: "a" } },
    ]);
    expect(status).toBe(400);
    expect(body.errors[0].detail).toMatch(/lid "a"/);
  });
});
