/**
 * `unknownFieldsetMembers: "ignore"`: a sparse fieldset's unknown names are
 * dropped before the query decodes, and so is a `fields[TYPE]` for a type
 * the endpoint never returns. An endpoint that declares no fieldset keeps
 * the 400.
 */
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as JsonApiConfig from "./JsonApiConfig.js";
import * as Middleware from "./Middleware.js";
import * as Relationship from "./Relationship.js";
import { make as Resource } from "./Resource.js";
import { layerPlatform } from "./Registry.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Person = Resource("people", { attributes: { name: Schema.String } });
const Article = Resource("articles", {
  attributes: { title: Schema.String, body: Schema.String },
  relationships: { author: Relationship.optional(() => Person) },
});

const Api = HttpApi.make("blog").add(
  Group.make(Article, Endpoint.get(Article, { fields: true }), Endpoint.list(Article)),
);

const article = Article.make({
  id: Article.Id.make("1"),
  attributes: { title: "Hello", body: "World" },
  relationships: { author: { data: null } },
});

// The decoded fieldsets each request reached the handler with.
const seen: Array<unknown> = [];

const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
  handlers
    .handle("get", ({ query }) => {
      seen.push(query.fields);
      return Effect.succeed({ data: article });
    })
    .handle("list", () => Effect.succeed({ data: [article] })),
);

const request = async (
  middleware: Layer.Layer<Middleware.ContentNegotiation | Middleware.SchemaErrors>,
  path: string,
) => {
  const appLayer = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(ArticlesLive),
    Layer.provide(middleware),
    Layer.provide(layerPlatform),
  );
  const { dispose, handler } = HttpRouter.toWebHandler(appLayer);
  onTestFinished(() => dispose());
  const response = await handler(
    new Request(`http://localhost${path}`, { headers: { accept: MEDIA_TYPE } }),
  );
  const text = await response.text();
  return { status: response.status, body: () => readData(text) };
};

// The primary resource object of a 200's document.
const readData = (text: string) =>
  Schema.decodeSync(
    Schema.fromJsonString(
      Schema.Struct({
        data: Schema.Struct({
          attributes: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
          relationships: Schema.optionalKey(Schema.Unknown),
        }),
      }),
    ),
  )(text).data;

const ignoring = Middleware.layerWith({ unknownFieldsetMembers: "ignore" });

describe("unknownFieldsetMembers", () => {
  it("answers an unknown field name 400 by default", async () => {
    expect(
      (await request(Middleware.layer, "/articles/1?fields[articles]=title,nope")).status,
    ).toBe(400);
    expect((await request(Middleware.layer, "/articles/1?fields[comments]=x")).status).toBe(400);
  });

  it("drops unknown names under ignore, keeping the known ones", async () => {
    seen.length = 0;
    const { status, body } = await request(ignoring, "/articles/1?fields[articles]=title,nope");
    expect(status).toBe(200);
    expect(seen).toEqual([{ articles: ["title"] }]);
    expect(body().attributes).toEqual({ title: "Hello" });
    expect(body().relationships).toBeUndefined();
  });

  it("narrows the repeated-key spelling too", async () => {
    seen.length = 0;
    const path = "/articles/1?fields[articles]=nope&fields[articles]=body,author";
    expect((await request(ignoring, path)).status).toBe(200);
    expect(seen).toEqual([{ articles: ["body", "author"] }]);
  });

  it("selects no fields when every name is unknown", async () => {
    seen.length = 0;
    const { status, body } = await request(ignoring, "/articles/1?fields[articles]=nope");
    expect(status).toBe(200);
    expect(seen).toEqual([{ articles: [] }]);
    expect(body().attributes).toEqual({});
  });

  it("drops a fieldset for a type the endpoint never returns", async () => {
    seen.length = 0;
    const { status } = await request(
      ignoring,
      "/articles/1?fields[comments]=x&fields[people]=name",
    );
    expect(status).toBe(200);
    expect(seen).toEqual([{ people: ["name"] }]);
  });

  it("still refuses a fieldset on an endpoint that declares none", async () => {
    expect((await request(ignoring, "/articles?fields[articles]=title")).status).toBe(400);
  });

  it("is on in the lenient preset", () => {
    expect(JsonApiConfig.lenient.unknownFieldsetMembers).toBe("ignore");
    expect(JsonApiConfig.strict.unknownFieldsetMembers).toBe("reject");
  });
});
