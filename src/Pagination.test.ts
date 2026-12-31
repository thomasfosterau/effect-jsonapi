import { it } from "@effect/vitest";
import { describe, expect, onTestFinished } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import * as CursorPagination from "./CursorPagination.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Handlers from "./Handlers.js";
import * as Middleware from "./Middleware.js";
import * as Pagination from "./Pagination.js";
import * as Query from "./Query.js";
import { layerPlatform } from "./Registry.js";
import * as Relationship from "./Relationship.js";
import * as Resource from "./Resource.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Article = Resource.make("articles", { attributes: { title: Schema.String } });

const byOffset = Pagination.offset({ maxLimit: 10, defaultLimit: 2 });
const byCursor = Pagination.cursor({
  defaultSize: 2,
  maxSize: 3,
  order: [{ field: "title", direction: "asc" }],
});

// The same collection under two strategies; neither endpoint lists the
// cursor profile's errors or URI itself.
const Api = HttpApi.make("blog").add(
  Group.make(
    Article,
    Endpoint.list(Article, { page: byOffset }),
    Endpoint.list(Article, { name: "feed", path: "/feed", page: byCursor, sort: true }),
  ),
);

const ids = ["1", "2", "3", "4", "5"];
const article = (id: string) =>
  Article.make({ id: Article.Id.make(id), attributes: { title: `Article ${id}` } });

const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
  handlers
    .handle("list", ({ query }) =>
      Effect.gen(function* () {
        const page = yield* byOffset.resolve(query);

        const items = Option.match(page.limit, {
          onNone: () => ids.slice(page.offset),
          onSome: (limit) => ids.slice(page.offset, page.offset + limit),
        });
        const served = { total: ids.length };
        return Handlers.collection(items.map(article), {
          links: byOffset.links("/articles", page, served),
          ...Option.match(byOffset.meta(page, served), {
            onNone: () => ({}),
            onSome: (meta) => ({ meta }),
          }),
        });
      }),
    )
    .handle("feed", ({ query }) =>
      Effect.gen(function* () {
        const page = yield* byCursor.resolve(query);

        const start = Option.match(page.after, {
          onNone: () => 0,
          onSome: (after) => ids.indexOf(after) + 1,
        });
        const items = ids.slice(start, start + page.size);
        const served = {
          first: Array.head(items),
          last: Array.last(items),
          hasPrev: Option.some(start > 0),
          hasNext: Option.some(start + items.length < ids.length),
          total: ids.length,
        };
        return Handlers.collection(items.map(article), {
          links: byCursor.links("/feed", page, served),
          ...Option.match(byCursor.meta(page, served), {
            onNone: () => ({}),
            onSome: (meta) => ({ meta }),
          }),
        });
      }),
    ),
);

const get = async (path: string) => {
  const { dispose, handler } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(Api).pipe(
      Layer.provide(ArticlesLive),
      Layer.provide(Middleware.layer),
      Layer.provide(layerPlatform),
    ),
  );
  onTestFinished(() => dispose());
  const response = await handler(
    new Request(`http://localhost${path}`, { headers: { accept: MEDIA_TYPE } }),
  );
  const body = Schema.decodeUnknownSync(Schema.Json)(await response.json());
  return { status: response.status, contentType: response.headers.get("content-type"), body };
};

describe("an endpoint taking a strategy", () => {
  it("pages by offset with the strategy's defaults, links and meta", async () => {
    const { status, body } = await get("/articles?page[offset]=2");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      data: [{ id: "3" }, { id: "4" }],
      meta: { totalCount: 5 },
      links: {
        self: "/articles?page[offset]=2&page[limit]=2",
        next: "/articles?page[offset]=4&page[limit]=2",
        last: "/articles?page[offset]=4&page[limit]=2",
      },
    });
  });

  it("declares a cursor strategy's profile and pages by cursor", async () => {
    const { status, contentType, body } = await get("/feed?page[after]=2");
    expect(status).toBe(200);
    expect(contentType).toBe(`${MEDIA_TYPE};profile="${CursorPagination.PROFILE_URI}"`);
    expect(body).toMatchObject({
      data: [{ id: "3" }, { id: "4" }],
      meta: { page: { total: 5 } },
      links: {
        prev: "/feed?page[size]=2&page[before]=3",
        next: "/feed?page[size]=2&page[after]=4",
      },
    });
  });

  it("answers with the errors the strategy declares", async () => {
    const tooLarge = await get("/feed?page[size]=4");
    expect(tooLarge.status).toBe(400);
    expect(tooLarge.body).toMatchObject({ errors: [{ meta: { page: { maxSize: 3 } } }] });

    const otherOrder = await get("/feed?sort=-title");
    expect(otherOrder.status).toBe(400);
    expect(otherOrder.body).toMatchObject({
      errors: [{ code: "unsupported-sort", source: { parameter: "sort" } }],
    });
  });
});

describe("resolve", () => {
  it.effect("fills the offset defaults in for a request with no page", () =>
    Effect.gen(function* () {
      expect(yield* Pagination.offset().resolve({})).toEqual({
        offset: 0,
        limit: Option.some(Pagination.DEFAULT_SIZE),
      });
      expect(yield* Pagination.number({ defaultNumber: 2 }).resolve({})).toEqual({
        number: 2,
        size: Option.some(Pagination.DEFAULT_SIZE),
      });
    }),
  );

  it.effect("keeps the default page size under a lower cap", () =>
    Effect.gen(function* () {
      expect((yield* Pagination.offset({ maxLimit: 10 }).resolve({})).limit).toEqual(
        Option.some(10),
      );
      expect((yield* Pagination.number({ maxSize: 5 }).resolve({})).size).toEqual(Option.some(5));
    }),
  );

  it.effect("pages every item only when the cap is lifted with `Infinity`", () =>
    Effect.gen(function* () {
      expect((yield* Pagination.offset({ maxLimit: Infinity }).resolve({})).limit).toEqual(
        Option.none(),
      );
      expect((yield* Pagination.number({ maxSize: Infinity }).resolve({})).size).toEqual(
        Option.none(),
      );
    }),
  );

  it.effect("pages in the request's sort, or else the declared order", () =>
    Effect.gen(function* () {
      const free = Pagination.cursor({ defaultSize: 5 });
      const sort = [{ field: "title", direction: "desc" }] as const;
      expect((yield* free.resolve({ sort })).order).toEqual(Option.some(sort));
      expect((yield* free.resolve({ sort: [] })).order).toEqual(Option.none());
      expect((yield* byCursor.resolve({ sort: [] })).order).toEqual(
        Option.some([{ field: "title", direction: "asc" }]),
      );
    }),
  );

  it.effect("reads a paginated relationship's declared order", () =>
    Effect.gen(function* () {
      const order = [{ field: "id", direction: "desc" }] as const;
      const comments = Relationship.paginated(() => Article, { order });
      const pages = Pagination.cursor({ defaultSize: 5, order: comments });
      expect((yield* pages.resolve({})).order).toEqual(Option.some(order));
      const refused = yield* Effect.flip(
        pages.resolve({ sort: [{ field: "id", direction: "asc" }] }),
      );
      expect(refused).toBeInstanceOf(CursorPagination.UnsupportedSort);
    }),
  );
});

describe("meta", () => {
  it("writes only the cursor meta the handler served", () => {
    const page = { size: 2, after: Option.none(), before: Option.none(), order: Option.none() };
    const served = {
      first: Option.none(),
      last: Option.none(),
      hasPrev: Option.none(),
      hasNext: Option.none(),
    };
    expect(byCursor.meta(page, served)).toEqual(Option.none());
    expect(byCursor.meta(page, { ...served, estimatedTotal: 40, rangeTruncated: true })).toEqual(
      Option.some({ page: { estimatedTotal: { bestGuess: 40 }, rangeTruncated: true } }),
    );
  });
});

describe("a custom strategy", () => {
  it("passes its fields to the query schema", () => {
    const strategy = Pagination.make({
      name: "token",
      fields: { token: Schema.optionalKey(Schema.String) },
      resolve: (request) => Effect.succeed(Option.fromUndefinedOr(request.page?.token)),
      links: (path) => ({ self: path }),
    });
    const query = Query.schema(Article, { page: strategy });
    expect(Schema.decodeSync(query)({ "page[token]": "t1" })).toEqual({
      page: { token: "t1" },
    });
    expect(Pagination.isStrategy(strategy)).toBe(true);
    expect(Pagination.isStrategy(Query.Page.Offset)).toBe(false);
  });
});
