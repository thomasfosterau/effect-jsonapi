import { describe, expect, onTestFinished } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Conformance from "./Conformance.js";
import * as Document from "./Document.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as JsonApiConfig from "./JsonApiConfig.js";
import * as Middleware from "./Middleware.js";
import * as Query from "./Query.js";
import * as Relationship from "./Relationship.js";
import { make as Resource } from "./Resource.js";
import * as ResourceService from "./ResourceService.js";
import { layerPlatform } from "./Registry.js";
import { stringify } from "./internal/json.js";
import { MEDIA_TYPE } from "./internal/media.js";
import * as Predicate from "effect/Predicate";

const Person = Resource("people", { attributes: { name: Schema.NonEmptyString } });
const Tag = Resource("tags", { attributes: { label: Schema.String } });
const Article = Resource("articles", {
  attributes: { title: Schema.NonEmptyString, rank: Schema.Int },
  relationships: {
    author: Relationship.one(() => Person, { writable: true }),
    editor: Relationship.optional(() => Person, { writable: true }),
    tags: Relationship.many(() => Tag),
  },
});

class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}
class PersonNotFound extends ApiError.make<PersonNotFound>()("PersonNotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}

const Api = HttpApi.make("blog")
  .add(
    Group.resource(Article, {
      error: [ArticleNotFound, ApiError.DuplicateId],
      page: Query.Page.Offset,
      relationshipInclude: true,
      endpoints: { list: { filter: { author: Schema.optionalKey(Schema.String) } } },
    }),
  )
  .add(
    Group.make(
      Person,
      Endpoint.get(Person, {
        error: [PersonNotFound, ApiError.DuplicateId],
        name: "show",
        path: "/authors/:id",
      }),
    ),
  );

const people = [
  Person.make({ id: Person.Id.make("1"), attributes: { name: "Dan" } }),
  Person.make({ id: Person.Id.make("2"), attributes: { name: "Tyler" } }),
];
const tags = [Tag.make({ id: Tag.Id.make("t1"), attributes: { label: "news" } })];
const article = (id: string, title: string, rank: number, author: string) =>
  Article.make({
    id: Article.Id.make(id),
    attributes: { title, rank },
    relationships: {
      author: { data: Person.ref(Person.Id.make(author)) },
      editor: { data: null },
      tags: { data: id === "1" ? [Tag.ref(Tag.Id.make("t1"))] : [] },
    },
  });

const serve = () => {
  const peopleService = ResourceService.memory(Person, {
    notFound: (id): PersonNotFound | ApiError.DuplicateId => new PersonNotFound({ id }),
    conflict: (id) => new ApiError.DuplicateId({ id }),
    initial: people,
  });
  const tagService = ResourceService.memory(Tag, {
    notFound: (id): ArticleNotFound | ApiError.DuplicateId => new ArticleNotFound({ id }),
    conflict: (id) => new ApiError.DuplicateId({ id }),
    initial: tags,
  });
  const app = Layer.unwrap(
    Effect.gen(function* () {
      const peopleLive = yield* peopleService;
      const tagLive = yield* tagService;

      return HttpApiBuilder.layer(Api).pipe(
        Layer.provide(
          ResourceService.layer(
            Api,
            "articles",
            Article,
            ResourceService.memory(Article, {
              notFound: (id): ArticleNotFound | ApiError.DuplicateId => new ArticleNotFound({ id }),
              conflict: (id) => new ApiError.DuplicateId({ id }),
              initial: [
                article("1", "Bravo", 2, "1"),
                article("2", "Alpha", 1, "2"),
                article("3", "Charlie", 3, "1"),
              ],
            }),
            {
              include: {
                people: ResourceService.includeTarget(peopleLive),
                tags: ResourceService.includeTarget(tagLive),
              },
              jsonapi: Document.v1_1,
            },
          ),
        ),
        Layer.provide(ResourceService.layer(Api, "people", Person, peopleLive)),
      );
    }),
  ).pipe(Layer.provide(Middleware.layer), Layer.provide(layerPlatform));
  const { dispose, handler } = HttpRouter.toWebHandler(app);
  onTestFinished(() => dispose());
  return async (method: string, path: string, body: Schema.Json = null) => {
    const response = await handler(
      new Request(`http://localhost${path}`, {
        method,
        headers: { accept: MEDIA_TYPE, "content-type": MEDIA_TYPE },
        body: body === null ? null : stringify(body),
      }),
    );
    return {
      status: response.status,
      location: response.headers.get("location"),
      body: response.status === 204 ? undefined : await response.json(),
    };
  };
};

describe("ResourceService.layer over the in-memory service", () => {
  it("serves a resource with its included members", async () => {
    const request = serve();
    const { status, body } = await request("GET", "/articles/1?include=author,tags");
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ type: "articles", id: "1", attributes: { title: "Bravo" } });
    expect(body.links).toEqual({ self: "/articles/1" });
    expect(
      body.included.map((result: { type: string; id: string }) => `${result.type}:${result.id}`),
    ).toEqual(["people:1", "tags:t1"]);
  });

  it("answers the service's not-found error", async () => {
    const request = serve();
    const { status, body } = await request("GET", "/articles/9");
    expect(status).toBe(404);
    expect(body.errors[0].code).toBe("article_not_found");
  });

  it("filters, sorts and pages a list, with pagination links", async () => {
    const request = serve();
    const { status, body } = await request(
      "GET",
      "/articles?filter[author]=1&sort=-rank&page[offset]=0&page[limit]=1",
    );
    expect(status).toBe(200);
    expect(body.data.map((datum: { id: string }) => datum.id)).toEqual(["3"]);
    expect(body.links.next).toBe(
      "/articles?filter[author]=1&sort=-rank&page[offset]=1&page[limit]=1",
    );
    expect(body.links.prev).toBeNull();

    const sorted = await request("GET", "/articles?sort=title");
    expect(sorted.body.data.map((datum: { id: string }) => datum.id)).toEqual(["2", "1", "3"]);
  });

  it("creates, updates and deletes", async () => {
    const request = serve();
    const created = await request("POST", "/articles", {
      data: {
        type: "articles",
        attributes: { title: "Delta", rank: 4 },
        relationships: { author: { data: { type: "people", id: "2" } } },
      },
    });
    expect(created.status).toBe(201);
    expect(created.location).toBe("/articles/4");
    expect(created.body.data.relationships).toMatchObject({
      editor: { data: null },
      tags: { data: [] },
    });

    const updated = await request("PATCH", "/articles/4", {
      data: { type: "articles", id: "4", attributes: { title: "Echo" } },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data.attributes).toEqual({ title: "Echo", rank: 4 });

    expect((await request("DELETE", "/articles/4")).status).toBe(204);
    expect((await request("GET", "/articles/4")).status).toBe(404);
  });

  it("serves related resources and linkage", async () => {
    const request = serve();
    const author = await request("GET", "/articles/2/author");
    expect(author.status).toBe(200);
    expect(author.body.data).toMatchObject({ type: "people", id: "2" });

    const editor = await request("GET", "/articles/2/editor");
    expect(editor.body.data).toBeNull();

    const related = await request("GET", "/articles/1/tags");
    expect(related.body.data.map((datum: { id: string }) => datum.id)).toEqual(["t1"]);

    const linkage = await request("GET", "/articles/1/relationships/tags");
    expect(linkage.body.data).toEqual([{ type: "tags", id: "t1" }]);
    expect(linkage.body.links).toMatchObject({ related: "/articles/1/tags" });
    expect(linkage.body.jsonapi).toEqual({ version: "1.1" });
    expect(linkage.body.included).toBeUndefined();
  });

  it("includes a relationship's members by its own name on its linkage endpoint", async () => {
    const request = serve();
    const tags = await request("GET", "/articles/1/relationships/tags?include=tags");
    expect(tags.status).toBe(200);
    expect(tags.body.included).toEqual([
      expect.objectContaining({ type: "tags", id: "t1", attributes: { label: "news" } }),
    ]);
    const author = await request("GET", "/articles/1/relationships/author?include=author");
    expect(author.body.included).toEqual([expect.objectContaining({ type: "people", id: "1" })]);
  });

  it("writes relationships", async () => {
    const request = serve();
    const added = await request("POST", "/articles/2/relationships/tags", {
      data: [{ type: "tags", id: "t1" }],
    });
    expect(added.status).toBe(200);
    expect(added.body.data).toEqual([{ type: "tags", id: "t1" }]);

    const removed = await request("DELETE", "/articles/2/relationships/tags", {
      data: [{ type: "tags", id: "t1" }],
    });
    expect(removed.status).toBe(204);

    const replaced = await request("PATCH", "/articles/2/relationships/editor", {
      data: { type: "people", id: "1" },
    });
    expect(replaced.status).toBe(200);
    expect(replaced.body.data).toEqual({ type: "people", id: "1" });
    expect((await request("GET", "/articles/2/editor")).body.data.id).toBe("1");
  });

  it("dispatches a renamed, re-pathed endpoint by its operation", async () => {
    const request = serve();
    const { status, body } = await request("GET", "/authors/2");
    expect(status).toBe(200);
    expect(body.links.self).toBe("/authors/2");
  });
});

describe("ResourceService.layer", () => {
  it.effect("dies when the service lacks a member an endpoint calls", () => {
    const Lone = HttpApi.make("lone").add(
      Group.make(Person, Endpoint.get(Person), Endpoint.list(Person)),
    );
    const live = ResourceService.layer(Lone, "people", Person, {
      find: (id) => Effect.succeed(Person.make({ id, attributes: { name: "Dan" } })),
    });
    return Effect.map(Effect.exit(Layer.build(live).pipe(Effect.scoped)), (exit) => {
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toMatch(/"list" endpoint of "people" needs the service's `list`/);
    });
  });
});

// A fresh in-process server: the blog over new in-memory stores.
const live = Effect.fn("live")(function* (policy: JsonApiConfig.Policy = JsonApiConfig.strict) {
  const peopleLive = yield* ResourceService.memory(Person, {
    notFound: (id): PersonNotFound | ApiError.DuplicateId => new PersonNotFound({ id }),
    conflict: (id) => new ApiError.DuplicateId({ id }),
    initial: people,
  });
  const tagLive = yield* ResourceService.memory(Tag, {
    notFound: (id): ArticleNotFound | ApiError.DuplicateId => new ArticleNotFound({ id }),
    conflict: (id) => new ApiError.DuplicateId({ id }),
    initial: tags,
  });

  return Layer.mergeAll(
    ResourceService.layer(
      Api,
      "articles",
      Article,
      ResourceService.memory(Article, {
        notFound: (id): ArticleNotFound | ApiError.DuplicateId => new ArticleNotFound({ id }),
        conflict: (id) => new ApiError.DuplicateId({ id }),
        initial: [article("1", "Bravo", 2, "1"), article("2", "Alpha", 1, "2")],
      }),
      {
        include: {
          people: ResourceService.includeTarget(peopleLive),
          tags: ResourceService.includeTarget(tagLive),
        },
        missingTarget: (identifier) => new ArticleNotFound({ id: identifier.id }),
      },
    ),
    ResourceService.layer(Api, "people", Person, peopleLive),
  ).pipe(Layer.provideMerge(Middleware.layer), Layer.provide(JsonApiConfig.layer(policy)));
});

const failedRules = (options: Conformance.Options, policy?: JsonApiConfig.Policy) =>
  Effect.flatMap(live(policy), (layer) =>
    Conformance.verify(Api, {
      tiers: ["spec"],
      ids: { articles: "1", people: "1" },
      ...options,
    }).pipe(
      Effect.provide(Layer.mergeAll(layer, layerPlatform)),
      Effect.scoped,
      Effect.map((report) =>
        report.outcomes
          .filter((outcome) => Predicate.isTagged(outcome, "Failed"))
          .map((outcome) => outcome.rule.id),
      ),
    ),
  );

describe("ResourceService.layer under the conformance kit", () => {
  it.effect("passes every spec read rule", () =>
    Effect.map(failedRules({}), (failed) => expect(failed).toEqual([])),
  );

  it.effect("passes every spec write rule", () =>
    Effect.map(
      failedRules({
        mutating: true,
        writes: {
          articles: {
            create: () => ({
              type: "articles",
              attributes: { title: "Probe", rank: 9 },
              relationships: { author: { data: { type: "people", id: "1" } } },
            }),
            update: () => ({ attributes: { title: "Probe (updated)" } }),
          },
        },
      }),
      (failed) => expect(failed).toEqual([]),
    ),
  );

  // Each of these is a choice the specification leaves to the server, so the
  // spec tier holds under it too. (`unknownQueryParameters: "ignore"` is not:
  // §Query Parameters requires the 400.)
  it.effect("passes every spec read rule under the permissive policies", () =>
    Effect.map(
      failedRules(
        {},
        JsonApiConfig.make({ acceptWithoutJsonApi: "serve", unknownFieldsetMembers: "ignore" }),
      ),
      (failed) => expect(failed).toEqual([]),
    ),
  );
});

describe("create with a client-generated id", () => {
  const ClientArticle = Resource("articles", {
    clientId: "optional",
    attributes: { title: Schema.NonEmptyString, rank: Schema.Int },
  });
  const clientIdApi = HttpApi.make("client-id").add(
    Group.make(
      ClientArticle,
      Endpoint.create(ClientArticle, {
        clientId: "optional",
        error: [ArticleNotFound, ApiError.DuplicateId],
      }),
    ),
  );

  const serveClientIds = () => {
    const app = Layer.unwrap(
      Effect.map(
        ResourceService.memory(ClientArticle, {
          notFound: (id): ArticleNotFound | ApiError.DuplicateId => new ArticleNotFound({ id }),
          conflict: (id) => new ApiError.DuplicateId({ id }),
          initial: [
            ClientArticle.make({
              id: ClientArticle.Id.make("1"),
              attributes: { title: "Bravo", rank: 2 },
            }),
            ClientArticle.make({
              id: ClientArticle.Id.make("3"),
              attributes: { title: "Charlie", rank: 3 },
            }),
          ],
        }),
        (service) =>
          HttpApiBuilder.layer(clientIdApi).pipe(
            Layer.provide(
              ResourceService.layer(
                clientIdApi,
                "articles",
                ClientArticle,
                Effect.succeed(service),
              ),
            ),
            Layer.provide(Middleware.layer),
            Layer.provide(layerPlatform),
          ),
      ),
    );
    const { dispose, handler } = HttpRouter.toWebHandler(app);
    onTestFinished(() => dispose());
    return async (body: Schema.Json) => {
      const response = await handler(
        new Request("http://localhost/articles", {
          method: "POST",
          headers: { accept: MEDIA_TYPE, "content-type": MEDIA_TYPE },
          body: stringify(body),
        }),
      );
      return {
        status: response.status,
        location: response.headers.get("location"),
        body: await response.json(),
      };
    };
  };

  it("answers 409 naming /data/id for an id that already exists, without overwriting", async () => {
    const post = serveClientIds();
    const conflict = await post({
      data: { type: "articles", id: "1", attributes: { title: "Hijack", rank: 9 } },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.errors[0]).toMatchObject({
      code: "duplicate_id",
      source: { pointer: "/data/id" },
    });
  });

  it("never assigns a server id that collides with a stored one", async () => {
    const post = serveClientIds();
    // Initial ids are "1" and "3": the counter must skip past both, not
    // regenerate "3" (the old counter started at initial.length and would).
    const created = await post({
      data: { type: "articles", attributes: { title: "Delta", rank: 4 } },
    });
    expect(created.status).toBe(201);
    expect(created.location).toBe("/articles/4");
  });

  it.effect("memory create fails with the conflict error and keeps the stored resource", () =>
    Effect.gen(function* () {
      const service = yield* ResourceService.memory(ClientArticle, {
        notFound: (id): ArticleNotFound | ApiError.DuplicateId => new ArticleNotFound({ id }),
        conflict: (id) => new ApiError.DuplicateId({ id }),
        initial: [
          ClientArticle.make({
            id: ClientArticle.Id.make("1"),
            attributes: { title: "Bravo", rank: 2 },
          }),
        ],
      });
      const exit = yield* Effect.exit(
        service.create({
          type: "articles",
          id: ClientArticle.Id.make("1"),
          attributes: { title: "Hijack", rank: 9 },
        }),
      );
      expect(exit).toEqual(Exit.fail(new ApiError.DuplicateId({ id: "1" })));
      const original = yield* service.find(ClientArticle.Id.make("1"), {});
      expect(original.attributes).toEqual({ title: "Bravo", rank: 2 });
    }),
  );
});

describe("ResourceService.memory sort profile", () => {
  const Note = Resource("notes", {
    attributes: { text: Schema.optionalKey(Schema.NullOr(Schema.String)) },
  });
  const serveNotes = (initial: ReadonlyArray<ResourceService.ValueOf<typeof Note>>) =>
    ResourceService.memory(Note, {
      notFound: (id): ArticleNotFound | ApiError.DuplicateId => new ArticleNotFound({ id }),
      conflict: (id) => new ApiError.DuplicateId({ id }),
      initial,
    });
  const idsOf = (page: ResourceService.Page<ResourceService.ValueOf<typeof Note>>) =>
    page.items.map((item) => item.id);

  it.effect("orders NULLs last ascending and first descending, breaking ties by id", () =>
    Effect.gen(function* () {
      const service = yield* serveNotes([
        Note.make({ id: Note.Id.make("1"), attributes: { text: "b" } }),
        Note.make({ id: Note.Id.make("2"), attributes: {} }),
        Note.make({ id: Note.Id.make("3"), attributes: { text: "a" } }),
        Note.make({ id: Note.Id.make("4"), attributes: { text: null } }),
      ]);
      const asc = yield* service.list({ sort: [{ field: "text", direction: "asc" }] });
      expect(idsOf(asc)).toEqual(["3", "1", "2", "4"]);
      const desc = yield* service.list({ sort: [{ field: "text", direction: "desc" }] });
      expect(idsOf(desc)).toEqual(["2", "4", "1", "3"]);
    }),
  );

  it.effect("compares strings in code-point order, not UTF-16 code-unit order", () =>
    Effect.gen(function* () {
      const service = yield* serveNotes([
        Note.make({ id: Note.Id.make("1"), attributes: { text: "😀" } }),
        Note.make({ id: Note.Id.make("2"), attributes: { text: "é" } }),
        Note.make({ id: Note.Id.make("3"), attributes: { text: "Z" } }),
      ]);
      const asc = yield* service.list({ sort: [{ field: "text", direction: "asc" }] });
      // code points: "Z" (0x5A) < "é" (0xE9) < "😀" (0x1F600); UTF-16 code
      // units would place "😀" (0xD83D…) before "é".
      expect(idsOf(asc)).toEqual(["3", "2", "1"]);
    }),
  );
});
