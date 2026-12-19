import { it, layer } from "@effect/vitest";
import { describe, expect, expectTypeOf } from "vite-plus/test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpApi, HttpApiTest } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Handlers from "./Handlers.js";
import * as Middleware from "./Middleware.js";
import { layerPlatform } from "./Registry.js";
import { make as Resource } from "./Resource.js";
import * as ResourceService from "./ResourceService.js";

const Article = Resource("articles", {
  attributes: { title: Schema.String, published: Schema.Boolean },
});

class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}

const Api = HttpApi.make("blog").add(
  Group.resource(Article, { error: [ArticleNotFound, ApiError.DuplicateId] }).add(
    Endpoint.action(Article, "publish", { error: [ArticleNotFound, ApiError.DuplicateId] }),
  ),
);

class Clock extends Context.Service<Clock, { readonly stamp: string }>()("test/Clock") {}

const article = (id: string, title: string, published: boolean) =>
  Article.make({ id: Article.Id.make(id), attributes: { title, published } });

const articles = ResourceService.memory(Article, {
  notFound: (id): ArticleNotFound | ApiError.DuplicateId => new ArticleNotFound({ id }),
  conflict: (id) => new ApiError.DuplicateId({ id }),
  initial: [article("1", "Hello", false), article("2", "World", false)],
});

const live = ResourceService.layer(Api, "articles", Article, articles, {
  handlers: (handlers) =>
    Effect.map(Effect.service(Clock), ({ stamp }) =>
      handlers
        .handle("publish", ({ params }) =>
          Effect.succeed(Handlers.data(article(params.id, `Published ${stamp}`, true))),
        )
        .handle("get", ({ params }) =>
          Effect.succeed(Handlers.data(article(params.id, "By hand", false))),
        ),
    ),
});

describe("ResourceService.layer handlers", () => {
  it("adds what building the hand-written handlers requires to the layer's requirements", () => {
    expectTypeOf<Clock>().toExtend<Layer.Services<typeof live>>();
  });

  it.effect("dies without them, on an endpoint no Endpoint.* operation built", () =>
    Effect.map(
      Effect.exit(
        Layer.build(ResourceService.layer(Api, "articles", Article, articles)).pipe(Effect.scoped),
      ),
      (exit) => {
        expect(Exit.isFailure(exit)).toBe(true);
        expect(String(exit)).toMatch(/"publish" endpoint of "articles" was not built/);
      },
    ),
  );
});

const buildClient = HttpApiTest.groups(Api, ["articles"]);

layer(
  Layer.provideMerge(
    live.pipe(Layer.provide(Layer.succeed(Clock, { stamp: "today" }))),
    Layer.merge(Middleware.layer, layerPlatform),
  ),
  { buildPerTest: true },
)("ResourceService.layer with handlers", (it) => {
  it.effect("serves an action by hand and the rest over the service", () =>
    Effect.gen(function* () {
      const client = yield* buildClient;
      const published = yield* client.articles.publish({ params: { id: Article.Id.make("1") } });
      expect(published.data.attributes).toEqual({ title: "Published today", published: true });
      const listed = yield* client.articles.list({ query: {} });
      expect(listed.data.map((resource) => resource.attributes.title)).toEqual(["Hello", "World"]);
    }),
  );

  it.effect("prefers a hand-written handler to the generic one", () =>
    Effect.gen(function* () {
      const client = yield* buildClient;
      const document = yield* client.articles.get({
        params: { id: Article.Id.make("2") },
        query: {},
      });
      expect(document.data.attributes.title).toBe("By hand");
    }),
  );
});
