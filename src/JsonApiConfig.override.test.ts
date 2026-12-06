/**
 * `JsonApiConfig.Override` on a group or an endpoint: the middleware reads it
 * per request, the endpoint's beating the group's, which beats the layer's.
 */
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as JsonApiConfig from "./JsonApiConfig.js";
import * as Middleware from "./Middleware.js";
import { layerPlatform } from "./Registry.js";
import * as Resource from "./Resource.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Article = Resource.make("articles", { attributes: { title: Schema.String } });
const Person = Resource.make("people", { attributes: { name: Schema.String } });

const Api = HttpApi.make("override").add(
  Group.make(
    Article,
    Endpoint.get(Article).annotate(JsonApiConfig.Override, {
      acceptWithoutJsonApi: "notAcceptable",
      allowedQueryParameters: ["_", "lang"],
    }),
    Endpoint.list(Article),
  ).annotate(JsonApiConfig.Override, { acceptWithoutJsonApi: "serve", varyAccept: false }),
  Group.make(Person, Endpoint.list(Person)),
);

const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
  handlers
    .handle("get", ({ params }) =>
      Effect.succeed({
        data: Article.make({ id: params.id, attributes: { title: "t" } }),
      }),
    )
    .handle("list", () => Effect.succeed({ data: [] })),
);

const PeopleLive = HttpApiBuilder.group(Api, "people", (handlers) =>
  handlers.handle("list", () => Effect.succeed({ data: [] })),
);

const App = HttpApiBuilder.layer(Api).pipe(
  Layer.provide([ArticlesLive, PeopleLive]),
  Layer.provide(Middleware.layer),
  Layer.provide(layerPlatform),
);

const send = async (path: string, accept = MEDIA_TYPE) => {
  const { dispose, handler } = HttpRouter.toWebHandler(App);
  const response = await handler(
    new Request(`http://localhost${path}`, { headers: { accept } }),
  ).finally(dispose);
  return { status: response.status, vary: response.headers.get("vary") };
};

describe("JsonApiConfig.Override", () => {
  it("applies a group's policy to its endpoints", async () => {
    expect(await send("/articles", "application/json")).toEqual({ status: 200, vary: null });
  });

  it("leaves other groups to the layer's policy", async () => {
    expect(await send("/people", "application/json")).toEqual({ status: 406, vary: "Accept" });
  });

  it("lets an endpoint's policy beat its group's", async () => {
    expect((await send("/articles/1", "application/json")).status).toBe(406);
    // The group's `varyAccept: false` still holds where the endpoint is silent.
    expect(await send("/articles/1")).toEqual({ status: 200, vary: null });
  });

  it("reads allowedQueryParameters per endpoint", async () => {
    expect((await send("/articles/1?lang=en")).status).toBe(200);
    expect((await send("/articles?lang=en")).status).toBe(400);
  });
});
