/**
 * Per-endpoint extensions: an endpoint's own extension URIs
 * (`Endpoint.withExtensions`, and the atomic extension on
 * `Endpoint.operations`) are negotiated on that endpoint alone, on top of the
 * api-wide ones.
 */
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import * as Atomic from "./Atomic.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Middleware from "./Middleware.js";
import { make as Resource } from "./Resource.js";
import { layerPlatform } from "./Registry.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Article = Resource("articles", { attributes: { title: Schema.String } });
const BULK = "https://example.com/ext/bulk";

const Api = HttpApi.make("blog")
  .add(
    Group.make(
      Article,
      Endpoint.get(Article),
      Endpoint.withExtensions(Endpoint.list(Article), [BULK]),
    ),
  )
  .add(Group.make("operations", Endpoint.operations([Article])));

const article = Article.make({ id: Article.Id.make("1"), attributes: { title: "Hello" } });

const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
  handlers
    .handle("get", () => Effect.succeed({ data: article }))
    .handle("list", () => Effect.succeed({ data: [article] })),
);
const OperationsLive = HttpApiBuilder.group(Api, "operations", (handlers) =>
  handlers.handle("operations", () => Effect.succeed({ "atomic:results": [{}] })),
);

const send = async (
  middleware: Layer.Layer<
    Middleware.ContentNegotiation | Middleware.SchemaErrors | Middleware.CreatedLocation
  >,
  path: string,
  init: RequestInit,
) => {
  const appLayer = HttpApiBuilder.layer(Api).pipe(
    Layer.provide([ArticlesLive, OperationsLive]),
    Layer.provide(middleware),
    Layer.provide(layerPlatform),
  );
  const { dispose, handler } = HttpRouter.toWebHandler(appLayer);
  onTestFinished(() => dispose());
  return (await handler(new Request(`http://localhost${path}`, init))).status;
};

const operations = {
  method: "POST",
  headers: { "content-type": Atomic.MEDIA_TYPE, accept: Atomic.MEDIA_TYPE },
  body: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))({
    "atomic:operations": [{ op: "remove", ref: { type: "articles", id: "1" } }],
  }),
};
const withExt = (ext: string) => ({ headers: { accept: `${MEDIA_TYPE}; ext="${ext}"` } });

describe("per-endpoint extensions", () => {
  it("negotiates the atomic extension on /operations with no api-wide option", async () => {
    expect(await send(Middleware.layer, "/operations", operations)).toBe(200);
  });

  it("refuses an endpoint's extension on every other endpoint", async () => {
    expect(await send(Middleware.layer, "/articles/1", withExt(Atomic.EXTENSION_URI))).toBe(406);
    expect(await send(Middleware.layer, "/articles/1", withExt(BULK))).toBe(406);
  });

  it("accepts an extension declared with withExtensions on its endpoint", async () => {
    expect(await send(Middleware.layer, "/articles", withExt(BULK))).toBe(200);
    expect(await send(Middleware.layer, "/articles", withExt(Atomic.EXTENSION_URI))).toBe(406);
  });

  it("adds to the api-wide extensions rather than replacing them", async () => {
    const atomic = Middleware.layerWith({ extensions: [Atomic.EXTENSION_URI] });
    expect(await send(atomic, "/articles", withExt(Atomic.EXTENSION_URI))).toBe(200);
    expect(await send(atomic, "/articles", withExt(BULK))).toBe(200);
  });
});
