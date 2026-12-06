/**
 * The `error` option: one error schema or a list, `ApiError.make` classes
 * (answered with an error document) beside any other error schema (answered
 * as it declares), on the constructors and on `Group.resource`.
 */
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiError } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Middleware from "./Middleware.js";
import { platformLayer } from "./Registry.js";
import * as Resource from "./Resource.js";
import { MEDIA_TYPE } from "./internal/media.js";

class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
  status: 404,
  title: "Article not found",
}) {}

const Article = Resource.make("articles", { attributes: { title: Schema.String } });

const Api = HttpApi.make("errors").add(
  Group.make(
    Article,
    Endpoint.get(Article, { error: [ArticleNotFound, HttpApiError.Forbidden] }),
    Endpoint.delete(Article, { error: HttpApiError.Forbidden }),
  ),
);

const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
  handlers
    .handle("get", ({ params }) =>
      params.id === "1"
        ? Effect.fail(new ArticleNotFound({}))
        : Effect.fail(new HttpApiError.Forbidden({})),
    )
    .handle("delete", () => Effect.fail(new HttpApiError.Forbidden({}))),
);

const ResourceApi = HttpApi.make("resource").add(
  Group.resource(Article, { error: HttpApiError.Forbidden, relationships: false }),
);

const ResourceLive = HttpApiBuilder.group(ResourceApi, "articles", (handlers) =>
  handlers
    .handle("get", () => Effect.fail(new HttpApiError.Forbidden({})))
    .handle("list", () => Effect.fail(new HttpApiError.Forbidden({})))
    .handle("create", () => Effect.fail(new HttpApiError.Forbidden({})))
    .handle("update", () => Effect.fail(new HttpApiError.Forbidden({})))
    .handle("delete", () => Effect.fail(new HttpApiError.Forbidden({}))),
);

const serve = <R>(app: Layer.Layer<never, never, R>) =>
  app.pipe(Layer.provide(Middleware.layer), Layer.provide(platformLayer));

const ArticlesApp = serve(HttpApiBuilder.layer(Api).pipe(Layer.provide(ArticlesLive)));
const ResourceApp = serve(HttpApiBuilder.layer(ResourceApi).pipe(Layer.provide(ResourceLive)));

const send = async (
  method: string,
  path: string,
  app: Layer.Layer<never, never, HttpRouter.HttpRouter> = ArticlesApp,
) => {
  const { dispose, handler } = HttpRouter.toWebHandler(app);
  const response = await handler(
    new Request(`http://localhost${path}`, { method, headers: { accept: MEDIA_TYPE } }),
  ).finally(dispose);
  return { status: response.status, type: response.headers.get("content-type") };
};

describe("Endpoint error option", () => {
  it("answers an ApiError class in a list with its error document", async () => {
    expect(await send("GET", "/articles/1")).toEqual({ status: 404, type: MEDIA_TYPE });
  });

  it("answers another error schema in a list as it declares", async () => {
    expect((await send("GET", "/articles/2")).status).toBe(403);
  });

  it("takes one error schema", async () => {
    expect((await send("DELETE", "/articles/1")).status).toBe(403);
  });

  it("threads Group.resource's error to its endpoints", async () => {
    expect((await send("GET", "/articles/1", ResourceApp)).status).toBe(403);
    expect((await send("DELETE", "/articles/1", ResourceApp)).status).toBe(403);
  });
});
