import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApi, HttpApiClient } from "effect/http-api";
import { describe, expect } from "vite-plus/test";
import * as Client from "./Client.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Resource from "./Resource.js";
import { stringify } from "./internal/json.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Article = Resource.make("articles", {
  attributes: { title: Schema.String, rev: Schema.String },
  version: { attribute: "rev" },
});

const Api = HttpApi.make("client-conditional").add(
  Group.make(
    Article,
    Endpoint.get(Article, { conditional: true }),
    Endpoint.update(Article, { preconditions: "required" }),
  ),
);

const document = (id: string, rev: string) =>
  stringify({
    data: {
      type: "articles",
      id,
      attributes: { title: `Article ${id}`, rev },
    },
  });

const response = (request: HttpClientRequest.HttpClientRequest, id: string, rev: string) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(document(id, rev), {
      status: 200,
      headers: { "content-type": MEDIA_TYPE, etag: `"${rev}"` },
    }),
  );

const notModified = (request: HttpClientRequest.HttpClientRequest, rev: string) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(null, { status: 304, headers: { etag: `"${rev}"` } }),
  );

type Groups = typeof Api extends HttpApi.HttpApi<string, infer G> ? G : never;
type ApiClient = HttpApiClient.Client<Groups>;

const get = (client: ApiClient, id = "1") =>
  client.articles.get({ params: { id: Article.Id.make(id) }, query: {}, headers: {} });

describe("Client conditional requests", () => {
  it.effect("revalidates, decodes a cached 304, and supplies If-Match from the document", () => {
    const sent: Array<HttpClientRequest.HttpClientRequest> = [];
    let reads = 0;
    const http = HttpClient.make((request) => {
      sent.push(request);
      if (request.method === "PATCH") return Effect.succeed(response(request, "1", "2"));
      reads++;
      if (reads === 1) return Effect.succeed(response(request, "1", "1"));
      if (reads === 2) return Effect.succeed(notModified(request, "1"));
      if (reads === 3) return Effect.succeed(response(request, "1", "2"));
      return Effect.succeed(notModified(request, "2"));
    });
    return Effect.gen(function* () {
      const client = yield* Client.make(Api, {
        baseUrl: "http://localhost",
        conditional: true,
      });

      const first = yield* get(client);
      const replayed = yield* get(client);
      expect(replayed).toEqual(first);
      yield* client.articles.update({
        params: { id: Article.Id.make("1") },
        payload: {
          data: {
            type: "articles",
            id: Article.Id.make("1"),
            attributes: { title: "Updated", rev: "2" },
          },
        },
        headers: Client.ifMatch(replayed),
      });
      const changed = yield* get(client);
      const changedReplay = yield* get(client);
      expect(changedReplay).toEqual(changed);
      expect(changed).not.toEqual(first);

      const readsSent = sent.filter((request) => request.method === "GET");
      expect(readsSent.map((request) => request.headers["if-none-match"])).toEqual([
        undefined,
        '"1"',
        undefined,
        '"2"',
      ]);
      expect(sent.find((request) => request.method === "PATCH")?.headers["if-match"]).toBe('"1"');
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));
  });

  it.effect("keys validators by URL", () => {
    const sent: Array<HttpClientRequest.HttpClientRequest> = [];
    const http = HttpClient.make((request) => {
      sent.push(request);
      const id = request.url.endsWith("/2") ? "2" : "1";
      const match = request.headers["if-none-match"];
      return Effect.succeed(
        match === undefined ? response(request, id, id) : notModified(request, id),
      );
    });
    return Effect.gen(function* () {
      const client = yield* Client.make(Api, {
        baseUrl: "http://localhost",
        conditional: true,
      });
      const first = yield* get(client, "1");
      const second = yield* get(client, "2");
      expect(yield* get(client, "1")).toEqual(first);
      expect(yield* get(client, "2")).toEqual(second);
      expect(sent.map((request) => request.headers["if-none-match"])).toEqual([
        undefined,
        undefined,
        '"1"',
        '"2"',
      ]);
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));
  });

  it.effect("leaves the client stateless when opted out", () => {
    const sent: Array<HttpClientRequest.HttpClientRequest> = [];
    const http = HttpClient.make((request) => {
      sent.push(request);
      const id = request.url.endsWith("/2") ? "2" : "1";
      return Effect.succeed(response(request, id, id));
    });
    return Effect.gen(function* () {
      const client = yield* Client.make(Api, { baseUrl: "http://localhost" });
      const first = yield* get(client, "1");
      yield* get(client, "1");
      yield* get(client, "2");
      expect(sent.map((request) => request.headers["if-none-match"])).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(() => Client.ifMatch(first)).toThrow(/conditional: true/);
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));
  });
});
