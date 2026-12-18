/**
 * JSON:API recommendation, "Supporting Clients Lacking `PATCH`": a `POST`
 * carrying `X-HTTP-Method-Override` is routed as the method it names, before
 * the router matches anything.
 *
 * The override is installed on the router, so these cases go through
 * `HttpRouter.toWebHandler`: `HttpApiTest` hands each call straight to its
 * group's handler, with no router and so no route to override.
 */
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Middleware from "./Middleware.js";
import { layerPlatform } from "./Registry.js";
import * as Resource from "./Resource.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Article = Resource.make("articles", { attributes: { title: Schema.String } });

const Api = HttpApi.make("method-override").add(
  Group.make(
    Article,
    Endpoint.get(Article),
    Endpoint.list(Article),
    Endpoint.create(Article),
    Endpoint.update(Article),
    Endpoint.delete(Article),
  ),
);

const article = (title: string) =>
  Article.make({ id: Article.Id.make("1"), attributes: { title } });

const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
  handlers
    .handle("get", () => Effect.succeed({ data: article("read") }))
    .handle("list", () => Effect.succeed({ data: [] }))
    .handle("create", () => Effect.succeed({ data: article("created") }))
    .handle("update", () => Effect.succeed({ data: article("patched") }))
    .handle("delete", () => Effect.void),
);

const send = async (
  override: Layer.Layer<never, never, HttpRouter.HttpRouter>,
  method: string,
  path: string,
  headers: Record<string, string> = {},
) => {
  const routes = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(ArticlesLive),
    Layer.provide(Middleware.layer),
    Layer.provide(layerPlatform),
  );
  const { dispose, handler } = HttpRouter.toWebHandler(Layer.merge(routes, override));
  const response = await handler(
    new Request(`http://localhost${path}`, {
      method,
      headers: { accept: MEDIA_TYPE, "content-type": MEDIA_TYPE, ...headers },
      body:
        method === "POST" || method === "PATCH"
          ? `{"data":{"type":"articles","id":"1","attributes":{"title":"t"}}}`
          : null,
    }),
  );
  const body = await response.text();
  await dispose();
  return { status: response.status, vary: response.headers.get("vary"), body };
};

const patchOnly = Middleware.layerMethodOverride({ allow: ["PATCH"] });

describe("X-HTTP-Method-Override", () => {
  it("routes a POST carrying the header as the PATCH it names", async () => {
    expect(
      await send(patchOnly, "POST", "/articles/1", { "x-http-method-override": "PATCH" }),
    ).toEqual({ status: 200, vary: "Accept", body: expect.stringContaining("patched") });
  });

  it("reads the header's value case-insensitively", async () => {
    expect(
      (await send(patchOnly, "POST", "/articles/1", { "x-http-method-override": "patch" })).body,
    ).toContain("patched");
  });

  it("ignores a method outside the allow-list", async () => {
    expect(
      (await send(patchOnly, "POST", "/articles/1", { "x-http-method-override": "DELETE" })).status,
    ).toBe(404);
  });

  it("never honours the header on a GET", async () => {
    expect(
      await send(patchOnly, "GET", "/articles/1", { "x-http-method-override": "PATCH" }),
    ).toMatchObject({ status: 200, body: expect.stringContaining("read") });
  });

  it("does nothing without the layer", async () => {
    expect(
      (await send(Layer.empty, "POST", "/articles/1", { "x-http-method-override": "PATCH" }))
        .status,
    ).toBe(404);
  });

  it("takes the rest of the allow-list", async () => {
    const both = Middleware.layerMethodOverride({ allow: ["PATCH", "DELETE"] });
    expect(
      (await send(both, "POST", "/articles/1", { "x-http-method-override": "delete" })).status,
    ).toBe(204);
  });
});
