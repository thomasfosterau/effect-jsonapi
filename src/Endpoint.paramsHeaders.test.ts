/**
 * The `params` and `headers` options: extra path parameters under a custom
 * `path` and request headers, decoded for the handler, sent by the client
 * and documented in OpenAPI, on the constructors and on `Group.resource`.
 */
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse, HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder, OpenApi } from "effect/http-api";
import * as Client from "./Client.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Idempotency from "./Idempotency.js";
import * as Middleware from "./Middleware.js";
import { platformLayer } from "./Registry.js";
import * as Resource from "./Resource.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Article = Resource.make("articles", { attributes: { title: Schema.String } });

const Locale = { "x-locale": Schema.String };

const Api = HttpApi.make("tenants").add(
  Group.make(
    Article,
    Endpoint.get(Article, {
      path: "/tenants/:tenant/articles/:id",
      params: { tenant: Schema.String },
      headers: Locale,
    }),
    Endpoint.create(Article, { headers: Locale, idempotency: true }),
  ),
);

const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
  handlers
    .handle("get", ({ params, headers }) =>
      Effect.succeed({
        data: Article.make({
          id: params.id,
          attributes: { title: `${params.tenant} ${headers["x-locale"]}` },
        }),
      }),
    )
    .handle("create", ({ headers }) =>
      Effect.succeed({
        data: Article.make({
          id: Article.Id.make("2"),
          attributes: { title: `${headers["x-locale"]} ${headers["idempotency-key"] ?? "none"}` },
        }),
      }),
    ),
);

const App = HttpApiBuilder.layer(Api).pipe(
  Layer.provide(ArticlesLive),
  Layer.provide(Middleware.layer),
  Layer.provide(Idempotency.layer()),
  Layer.provide(Idempotency.layerMemory()),
  Layer.provide(platformLayer),
);

const send = async (method: string, path: string, headers: Record<string, string>) => {
  const { dispose, handler } = HttpRouter.toWebHandler(App);
  const response = await handler(
    new Request(`http://localhost${path}`, {
      method,
      headers: { accept: MEDIA_TYPE, "content-type": MEDIA_TYPE, ...headers },
      body: method === "POST" ? '{"data":{"type":"articles","attributes":{"title":"t"}}}' : null,
    }),
  ).finally(dispose);
  return { status: response.status, body: await response.text() };
};

const titleOf = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ data: Schema.Struct({ attributes: Schema.Struct({ title: Schema.String }) }) }),
  ),
);

describe("Endpoint params and headers", () => {
  it("decodes a custom path's extra params and a declared header", async () => {
    const response = await send("GET", "/tenants/acme/articles/1", { "x-locale": "en" });
    expect(response.status).toBe(200);
    expect(titleOf(response.body).data.attributes.title).toBe("acme en");
  });

  it("answers a missing declared header with a 400", async () => {
    expect((await send("GET", "/tenants/acme/articles/1", {})).status).toBe(400);
  });

  it("merges declared headers with Idempotency-Key", async () => {
    const response = await send("POST", "/articles", {
      "x-locale": "fr",
      "idempotency-key": "k1",
    });
    expect(response.status).toBe(201);
    expect(titleOf(response.body).data.attributes.title).toBe("fr k1");
  });

  it("documents them in OpenAPI", () => {
    const spec = OpenApi.fromApi(Api);
    const get = spec.paths["/tenants/{tenant}/articles/{id}"]?.get;
    expect(get?.parameters.map((parameter) => [parameter.in, parameter.name])).toEqual(
      expect.arrayContaining([
        ["path", "tenant"],
        ["path", "id"],
        ["header", "x-locale"],
      ]),
    );
  });

  it.effect("are sent by the typed client", () =>
    Effect.gen(function* () {
      const sent: Array<HttpClientRequest.HttpClientRequest> = [];
      const http = HttpClient.make((request) => {
        sent.push(request);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response('{"data":{"type":"articles","id":"1","attributes":{"title":"t"}}}', {
              headers: { "content-type": MEDIA_TYPE },
            }),
          ),
        );
      });
      const client = yield* Client.make(Api, { baseUrl: "http://localhost" }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );
      yield* client.articles
        .get({
          params: { tenant: "acme", id: Article.Id.make("1") },
          headers: { "x-locale": "en" },
          query: {},
        })
        .pipe(Effect.provideService(HttpClient.HttpClient, http));
      expect(sent[0]?.url).toBe("http://localhost/tenants/acme/articles/1");
      expect(sent[0]?.headers["x-locale"]).toBe("en");
    }),
  );

  it("are threaded by Group.resource, per endpoint over resource-wide", () => {
    const group = Group.resource(Article, {
      headers: Locale,
      relationships: false,
      endpoints: {
        get: { path: "/tenants/:tenant/articles/:id", params: { tenant: Schema.String } },
        list: { headers: {} },
      },
    });
    const spec = OpenApi.fromApi(HttpApi.make("r").add(group));
    const names = (op?: { readonly parameters: ReadonlyArray<{ readonly name: string }> }) =>
      op?.parameters.map((parameter) => parameter.name) ?? [];
    expect(names(spec.paths["/tenants/{tenant}/articles/{id}"]?.get)).toEqual(
      expect.arrayContaining(["tenant", "id", "x-locale"]),
    );
    expect(names(spec.paths["/articles"]?.get)).not.toContain("x-locale");
    expect(names(spec.paths["/articles/{id}"]?.delete)).toContain("x-locale");
  });
});
