/**
 * The HttpApiClient constructors' JSON:API counterparts: each negotiates
 * like `Client.make`, and `decodeErrors: true` names `ErrorResponse` in the
 * error type.
 */
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApi } from "effect/http-api";
import * as Client from "./Client.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Resource from "./Resource.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Article = Resource.make("articles", { attributes: { title: Schema.String } });
const Api = HttpApi.make("blog").add(
  Group.make(Article, Endpoint.get(Article), Endpoint.delete(Article)),
);

const article = '{"data":{"type":"articles","id":"1","attributes":{"title":"t"}}}';
const notFound = '{"errors":[{"status":"404","title":"Not Found"}]}';

/** Records each request and answers with `status` and `body`. */
const recording = (
  sent: Array<HttpClientRequest.HttpClientRequest>,
  status: number,
  body: string,
): HttpClient.HttpClient =>
  HttpClient.make((request) => {
    sent.push(request);
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(status === 204 ? null : body, {
          status,
          headers: { "content-type": MEDIA_TYPE },
        }),
      ),
    );
  });

const id = Article.Id.make("1");

describe("Client constructors", () => {
  it.effect("make types decodeErrors' ErrorResponse, so catchTag type-checks", () =>
    Effect.gen(function* () {
      const client = yield* Client.make(Api, { baseUrl: "http://localhost", decodeErrors: true });
      const status = yield* client.articles.get({ params: { id }, query: {} }).pipe(
        Effect.map(() => 200),
        Effect.catchTag("ErrorResponse", (error) => Effect.succeed(error.status)),
      );
      expect(status).toBe(404);
    }).pipe(Effect.provideService(HttpClient.HttpClient, recording([], 404, notFound))),
  );

  it.effect("makeWith negotiates over the client it is given", () =>
    Effect.gen(function* () {
      const sent: Array<HttpClientRequest.HttpClientRequest> = [];
      const client = yield* Client.makeWith(Api, {
        httpClient: recording(sent, 200, article),
        baseUrl: "http://localhost",
      });
      yield* client.articles.get({ params: { id }, query: {} });
      expect(sent[0]?.headers["accept"]).toBe(MEDIA_TYPE);
    }),
  );

  it.effect("group and endpoint negotiate too, and type decodeErrors", () =>
    Effect.gen(function* () {
      const sent: Array<HttpClientRequest.HttpClientRequest> = [];
      const articles = yield* Client.group(Api, {
        group: "articles",
        httpClient: recording(sent, 204, ""),
        baseUrl: "http://localhost",
      });
      yield* articles.delete({ params: { id } });
      expect(sent[0]?.headers["content-type"]).toBe(MEDIA_TYPE);

      const get = yield* Client.endpoint(Api, {
        group: "articles",
        endpoint: "get",
        httpClient: recording(sent, 404, notFound),
        baseUrl: "http://localhost",
        decodeErrors: true,
      });
      const status = yield* get({ params: { id }, query: {} }).pipe(
        Effect.map(() => 200),
        Effect.catchTag("ErrorResponse", (error) => Effect.succeed(error.status)),
      );
      expect([sent[1]?.headers["accept"], status]).toEqual([MEDIA_TYPE, 404]);
    }),
  );

  it("urlBuilder builds the client's URLs", () => {
    const url = Client.urlBuilder(Api, { baseUrl: "http://localhost" });
    expect(url.articles.get({ params: { id }, query: {} })).toBe("http://localhost/articles/1");
  });
});

const PatchApi = HttpApi.make("patch").add(
  Group.make(Article, Endpoint.get(Article), Endpoint.update(Article)),
);

const updatePayload = {
  data: { type: "articles" as const, id: Article.Id.make("1"), attributes: { title: "t" } },
};

describe("Client methodOverride", () => {
  it.effect("sends a PATCH as a POST naming the method it means", () =>
    Effect.gen(function* () {
      const sent: Array<HttpClientRequest.HttpClientRequest> = [];
      const client = yield* Client.makeWith(PatchApi, {
        httpClient: recording(sent, 200, article),
        baseUrl: "http://localhost",
        methodOverride: true,
      });
      yield* client.articles.update({ params: { id }, payload: updatePayload });
      expect(sent[0]?.method).toBe("POST");
      expect(sent[0]?.headers["x-http-method-override"]).toBe("PATCH");
      // Still the JSON:API media type: only the method and the header change.
      expect(sent[0]?.headers["content-type"]).toBe(MEDIA_TYPE);
    }),
  );

  it.effect("leaves a read alone, with or without the option", () =>
    Effect.gen(function* () {
      const sent: Array<HttpClientRequest.HttpClientRequest> = [];
      const client = yield* Client.makeWith(PatchApi, {
        httpClient: recording(sent, 200, article),
        baseUrl: "http://localhost",
        methodOverride: true,
      });
      yield* client.articles.get({ params: { id }, query: {} });
      expect([sent[0]?.method, sent[0]?.headers["x-http-method-override"]]).toEqual([
        "GET",
        undefined,
      ]);
    }),
  );
});
