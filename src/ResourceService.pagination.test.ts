/**
 * `ResourceService.layer` pages through the endpoint's `Pagination.Strategy`:
 * the service receives the resolved page as `pagination`, and the document's
 * links and `meta` are the strategy's.
 */
import { assert, describe, expect, it, onTestFinished } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Group from "./Group.js";
import * as Middleware from "./Middleware.js";
import * as Pagination from "./Pagination.js";
import * as Relationship from "./Relationship.js";
import { make as Resource } from "./Resource.js";
import * as ResourceService from "./ResourceService.js";
import { layerPlatform } from "./Registry.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Comment = Resource("comments", { attributes: { body: Schema.String } });
const Article = Resource("articles", {
  attributes: { title: Schema.String },
  relationships: { comments: Relationship.paginated(() => Comment) },
});

class NotFound extends ApiError.make<NotFound>()("NotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}

const articles = Array.map(["1", "2", "3", "4", "5"], (id) =>
  Article.make({ id: Article.Id.make(id), attributes: { title: `Article ${id}` } }),
);
const comments = Array.map(["c1", "c2", "c3"], (id) =>
  Comment.make({ id: Comment.Id.make(id), attributes: { body: id } }),
);

// The items after the cursor `after` (an id), `size` of them.
// The pages `Pagination.cursor` and `Pagination.offset` decode.
const isCursorPage = Schema.is(
  Schema.Struct({ size: Schema.Finite, after: Schema.Option(Schema.String) }),
);
const isOffsetPage = Schema.is(
  Schema.Struct({ offset: Schema.Finite, limit: Schema.Option(Schema.Finite) }),
);

const cursorPage = <A extends { readonly id: string }>(
  items: ReadonlyArray<A>,
  page: ResourceService.ListQuery["pagination"],
) => {
  assert(isCursorPage(page), "the cursor group pages by cursor");
  const { after, size } = page;
  const start = Option.match(after, {
    onNone: () => 0,
    onSome: (id) => items.findIndex((item) => item.id === id) + 1,
  });
  const slice = items.slice(start, start + size);
  const served: Pagination.CursorServed = {
    first: Option.map(Array.head(slice), (item) => item.id),
    last: Option.map(Array.last(slice), (item) => item.id),
    hasPrev: Option.some(start > 0),
    hasNext: Option.some(start + size < items.length),
  };
  return { items: slice, served };
};

const serve = (page: "cursor" | "offset") => {
  const Api = HttpApi.make("blog").add(
    Group.resource(Article, {
      error: [NotFound, ApiError.DuplicateId],
      page:
        page === "cursor"
          ? Pagination.cursor({ defaultSize: 2, maxSize: 3 })
          : Pagination.offset({ defaultLimit: 2 }),
      endpoints: { create: false, update: false, delete: false },
    }),
  );
  const service: ResourceService.Service<typeof Article, NotFound> = {
    find: (id) =>
      Effect.fromOption(Array.findFirst(articles, (article) => article.id === id)).pipe(
        Effect.mapError(() => new NotFound({ id })),
      ),
    list: (query) =>
      Effect.succeed(
        page === "cursor"
          ? cursorPage(articles, query.pagination)
          : (() => {
              assert(isOffsetPage(query.pagination), "the offset group pages by offset");
              const { offset, limit } = query.pagination;
              const size = Option.getOrElse(limit, () => articles.length);
              return { items: articles.slice(offset, offset + size), total: articles.length };
            })(),
      ),
    related: (_id, _relationship, query) => Effect.succeed(cursorPage(comments, query.pagination)),
    setRelationship: () => Effect.void,
    addToRelationship: () => Effect.void,
    removeFromRelationship: () => Effect.void,
  };
  const app = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(ResourceService.layer(Api, "articles", Article, service)),
    Layer.provide(Middleware.layer),
    Layer.provide(layerPlatform),
  );
  const { dispose, handler } = HttpRouter.toWebHandler(app);
  onTestFinished(() => dispose());
  return async (path: string) => {
    const response = await handler(
      new Request(`http://localhost${path}`, { headers: { accept: MEDIA_TYPE } }),
    );
    return { status: response.status, body: await response.json() };
  };
};

describe("ResourceService.layer over a cursor strategy", () => {
  it("hands the service the resolved page and writes the profile's links", async () => {
    const request = serve("cursor");
    const { status, body } = await request("/articles?page[after]=2");
    expect(status).toBe(200);
    expect(body.data.map((item: { readonly id: string }) => item.id)).toEqual(["3", "4"]);
    expect(body.links.next).toBe("/articles?page[size]=2&page[after]=4");
    expect(body.links.prev).toBe("/articles?page[size]=2&page[before]=3");
  });

  it("answers the strategy's error for a page it refuses", async () => {
    const request = serve("cursor");
    const { status, body } = await request("/articles?page[size]=10");
    expect(status).toBe(400);
    expect(body.errors[0].source).toEqual({ parameter: "page[size]" });
  });

  it("pages a paginated relationship's related endpoint the same way", async () => {
    const request = serve("cursor");
    const { body } = await request("/articles/1/comments");
    expect(body.data.map((item: { readonly id: string }) => item.id)).toEqual(["c1", "c2"]);
    expect(body.links.next).toBe("/articles/1/comments?page[size]=2&page[after]=c2");
  });
});

describe("ResourceService.layer over an offset strategy", () => {
  it("applies the strategy's default and writes its links and meta", async () => {
    const request = serve("offset");
    const { body } = await request("/articles");
    expect(body.data).toHaveLength(2);
    expect(body.meta).toEqual({ totalCount: 5 });
    expect(body.links.next).toBe("/articles?page[offset]=2&page[limit]=2");
  });
});

describe("ResourceService.memory over the strategies", () => {
  const serveMemory = (page: "cursor" | "offset") => {
    const Api = HttpApi.make("blog").add(
      Group.resource(Article, {
        error: [NotFound, ApiError.DuplicateId],
        page:
          page === "cursor"
            ? Pagination.cursor({ defaultSize: 2, maxSize: 3 })
            : Pagination.offset({ defaultLimit: 2 }),
        endpoints: { create: false, update: false, delete: false },
      }),
    );
    const app = HttpApiBuilder.layer(Api).pipe(
      Layer.provide(
        ResourceService.layer(
          Api,
          "articles",
          Article,
          ResourceService.memory(Article, {
            notFound: (id): NotFound | ApiError.DuplicateId => new NotFound({ id }),
            conflict: (id) => new ApiError.DuplicateId({ id }),
            initial: articles,
          }),
        ),
      ),
      Layer.provide(Middleware.layer),
      Layer.provide(layerPlatform),
    );
    const { dispose, handler } = HttpRouter.toWebHandler(app);
    onTestFinished(() => dispose());
    return async (path: string) => {
      const response = await handler(
        new Request(`http://localhost${path}`, { headers: { accept: MEDIA_TYPE } }),
      );
      return { status: response.status, body: await response.json() };
    };
  };

  it("pages by the strategy's resolved default, so the items agree with the links", async () => {
    const request = serveMemory("offset");
    const first = await request("/articles");
    expect(first.body.data.map((item: { readonly id: string }) => item.id)).toEqual(["1", "2"]);
    expect(first.body.links.next).toBe("/articles?page[offset]=2&page[limit]=2");
    const second = await request("/articles?page[offset]=2&page[limit]=2");
    expect(second.body.data.map((item: { readonly id: string }) => item.id)).toEqual(["3", "4"]);
  });

  it("pages by cursor over the sorted collection", async () => {
    const request = serveMemory("cursor");
    const first = await request("/articles");
    expect(first.body.data.map((item: { readonly id: string }) => item.id)).toEqual(["1", "2"]);
    const second = await request("/articles?page[size]=2&page[after]=2");
    expect(second.body.data.map((item: { readonly id: string }) => item.id)).toEqual(["3", "4"]);
    const back = await request("/articles?page[size]=2&page[before]=3");
    expect(back.body.data.map((item: { readonly id: string }) => item.id)).toEqual(["1", "2"]);
  });
});
