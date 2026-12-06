import { describe, expect, it as test, onTestFinished } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Middleware from "./Middleware.js";
import { platformLayer } from "./Registry.js";
import { MEDIA_TYPE } from "./internal/media.js";
import * as Handlers from "./Handlers.js";
import { make as Resource } from "./Resource.js";

const Article = Resource("articles", { attributes: { title: Schema.String } });
const article = Article.make({ id: Article.Id.make("1"), attributes: { title: "Hi" } });

const answering = <A, E>(url: string, handler: Effect.Effect<A, E>, base?: string) =>
  handler.pipe(
    Handlers.withSelfLink(base === undefined ? {} : { base }),
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(new Request(`http://localhost${url}`)),
    ),
  );

describe("Handlers.withSelfLink", () => {
  it.effect("fills links.self with the request's path and query", () =>
    Effect.map(
      answering("/articles?page[offset]=10", Effect.succeed(Handlers.collection([article]))),
      (document) => expect(document.links).toEqual({ self: "/articles?page[offset]=10" }),
    ),
  );

  it.effect("keeps the document's other links and a self the handler set", () =>
    Effect.map(
      answering(
        "/articles",
        Effect.succeed(
          Handlers.collection([article], {
            links: { self: "/custom", next: "/articles?page[offset]=1" },
          }),
        ),
      ),
      (document) =>
        expect(document.links).toEqual({ self: "/custom", next: "/articles?page[offset]=1" }),
    ),
  );

  it.effect("prefixes base, without doubling its trailing slash", () =>
    Effect.map(
      answering("/articles/1", Effect.succeed(Handlers.data(article)), "https://example.com/"),
      (document) => expect(document.links).toEqual({ self: "https://example.com/articles/1" }),
    ),
  );

  it.effect("leaves a 204's absent document alone", () =>
    Effect.map(answering("/articles/1", Effect.void), (document) =>
      expect(document).toBeUndefined(),
    ),
  );
});

describe("Handlers.withSelfLink in a handler", () => {
  test("answers with the request's URL as self", async () => {
    const Api = HttpApi.make("blog").add(Group.make(Article, Endpoint.get(Article)));
    const Live = HttpApiBuilder.group(Api, "articles", (handlers) =>
      handlers.handle("get", () =>
        Effect.succeed(Handlers.data(article)).pipe(Handlers.withSelfLink()),
      ),
    );
    const { dispose, handler } = HttpRouter.toWebHandler(
      HttpApiBuilder.layer(Api).pipe(
        Layer.provide(Live),
        Layer.provide(Middleware.layer),
        Layer.provide(platformLayer),
      ),
    );
    onTestFinished(() => dispose());
    const response = await handler(
      new Request("http://localhost/articles/1", { headers: { accept: MEDIA_TYPE } }),
    );
    expect(await response.json()).toMatchObject({ links: { self: "/articles/1" } });
  });
});
