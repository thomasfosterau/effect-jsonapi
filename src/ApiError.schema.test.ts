import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerResponse } from "effect/http";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
} from "effect/http-api";
import { it } from "@effect/vitest";
import * as ApiError from "./ApiError.js";
import { MEDIA_TYPE } from "./internal/media.js";
import { layerPlatform } from "./Registry.js";

class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
  status: 404,
  code: "not_found",
  fields: { id: Schema.String },
  detail: (entry) => `Article ${entry.id} not found`,
}) {}

const document = {
  errors: [{ status: "404", code: "not_found", detail: "Article 7 not found", meta: { id: "7" } }],
};

// A plain HttpApi, built without the package's endpoint constructors: the
// class is declared as the endpoint's error as it is.
const Api = HttpApi.make("plain").add(
  HttpApiGroup.make("articles").add(
    HttpApiEndpoint.get("get", "/articles/:id", {
      params: { id: Schema.String },
      error: ArticleNotFound,
    }),
  ),
);

const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
  handlers.handle("get", ({ params }) => Effect.fail(new ArticleNotFound({ id: params.id }))),
);

// One request against a web handler, and the response's body.
const request = async (
  web: {
    readonly handler: (request: Request) => Promise<Response>;
    readonly dispose: () => Promise<void>;
  },
  url: string,
) => {
  const response = await web.handler(new Request(url)).finally(web.dispose);
  return { response, body: await response.json() };
};

describe("an ApiError class as an HttpApi error schema", () => {
  it("is the class itself behind `wire`", () => {
    expect(ArticleNotFound.wire).toBe(ArticleNotFound);
  });

  it("encodes and decodes the error document directly", () => {
    const encoded = Schema.encodeUnknownSync(ArticleNotFound)(new ArticleNotFound({ id: "7" }));
    expect(encoded).toEqual(document);
    const decoded = Schema.decodeSync(ArticleNotFound)(encoded);
    expect(decoded).toBeInstanceOf(ArticleNotFound);
    expect(decoded.id).toBe("7");
  });

  it("answers a declared failure on a plain HttpApiEndpoint with its document", async () => {
    const { response, body } = await request(
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(Api).pipe(Layer.provide(ArticlesLive), Layer.provide(layerPlatform)),
      ),
      "http://localhost/articles/7",
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toBe(MEDIA_TYPE);
    expect(body).toEqual(document);
  });

  it("answers an undeclared failure with its document", async () => {
    const route = HttpRouter.add(
      "GET",
      "/boom",
      Effect.fail(new ArticleNotFound({ id: "7" })).pipe(Effect.as(HttpServerResponse.empty())),
    );
    const { response, body } = await request(
      HttpRouter.toWebHandler(route),
      "http://localhost/boom",
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toBe(MEDIA_TYPE);
    expect(body).toEqual(document);
  });

  it("is accepted as a middleware error", () => {
    class Guard extends HttpApiMiddleware.Service<Guard>()("Guard", { error: ArticleNotFound }) {}
    expect(Guard.error.has(ArticleNotFound)).toBe(true);
  });
});
