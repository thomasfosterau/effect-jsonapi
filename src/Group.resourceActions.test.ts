/**
 * A generated group with custom actions: `Group.resource(...)` returns an
 * `HttpApiGroup`, whose `add` appends `Endpoint.action` /
 * `Endpoint.collectionAction` endpoints beside the generated ones, typed and
 * served like them.
 */
import { layer } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpApi, HttpApiBuilder, HttpApiSchema, HttpApiTest } from "effect/http-api";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Handlers from "./Handlers.js";
import * as Middleware from "./Middleware.js";
import { layerPlatform } from "./Registry.js";
import { make as Resource } from "./Resource.js";

const Article = Resource("articles", { attributes: { title: Schema.String } });

const Api = HttpApi.make("blog").add(
  Group.resource(Article, {
    endpoints: { list: false, create: false, update: false, delete: false },
  }).add(
    Endpoint.action(Article, "publish"),
    Endpoint.collectionAction(Article, "reindex", { success: HttpApiSchema.NoContent }),
  ),
);

const article = (id: string, title: string) =>
  Article.make({ id: Article.Id.make(id), attributes: { title } });

let reindexed = 0;
const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
  handlers
    .handle("get", ({ params }) => Effect.succeed(Handlers.data(article(params.id, "Draft"))))
    .handle("publish", ({ params }) =>
      Effect.succeed(Handlers.data(article(params.id, "Published"))),
    )
    .handle("reindex", () =>
      Effect.sync(() => {
        reindexed += 1;
      }),
    ),
);

const buildClient = HttpApiTest.groups(Api, ["articles"]);

layer(Layer.provideMerge(ArticlesLive, Layer.merge(Middleware.layer, layerPlatform)), {
  buildPerTest: true,
})("Group.resource with added actions", (it) => {
  it.effect("serves the generated endpoints and the actions side by side", () =>
    Effect.gen(function* () {
      const client = yield* buildClient;
      const id = Article.Id.make("1");
      const fetched = yield* client.articles.get({ params: { id }, query: {} });
      const published = yield* client.articles.publish({ params: { id } });
      yield* client.articles.reindex();
      expect(fetched.data.attributes.title).toBe("Draft");
      expect(published.data.attributes.title).toBe("Published");
      expect(reindexed).toBe(1);
    }),
  );
});
