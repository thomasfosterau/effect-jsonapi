import { describe, expect, it, onTestFinished } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder, OpenApi } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Handlers from "./Handlers.js";
import * as JsonApiConfig from "./JsonApiConfig.js";
import * as Middleware from "./Middleware.js";
import * as Relationship from "./Relationship.js";
import { layerPlatform } from "./Registry.js";
import * as Resource from "./Resource.js";
import * as ResourceService from "./ResourceService.js";
import { parse, stringify } from "./internal/json.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Person = Resource.make("people", {
  attributes: { name: Schema.String, rev: Schema.String },
  version: { attribute: "rev" },
});

const Article = Resource.make("articles", {
  attributes: { title: Schema.String, rev: Schema.String },
  relationships: { author: Relationship.one(() => Person) },
  version: { attribute: "rev" },
});

const ada = Person.make({
  id: Person.Id.make("9"),
  attributes: { name: "Ada", rev: "p1" },
});

const article = Article.make({
  id: Article.Id.make("1"),
  attributes: { title: "Hello", rev: "1" },
  relationships: { author: { data: Person.ref(Person.Id.make("9")) } },
});

const Api = HttpApi.make("conditional").add(
  Group.make(
    Article,
    Endpoint.get(Article, { conditional: true, include: true, fields: true }),
    Endpoint.list(Article),
  ),
);

const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
  handlers
    .handle("get", ({ query }) =>
      Effect.succeed(
        Handlers.data(article, query.include === undefined ? {} : { included: [ada] }),
      ),
    )
    .handle("list", () => Effect.succeed(Handlers.collection([article]))),
);

type Handler = (request: Request) => Promise<Response>;

const send = async (
  handler: Handler,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: Schema.Json,
) => {
  const response = await handler(
    new Request(`http://localhost${path}`, {
      method,
      headers: { accept: MEDIA_TYPE, "content-type": MEDIA_TYPE, ...headers },
      body: body === undefined ? null : stringify(body),
    }),
  );
  const text = await response.text();
  return {
    status: response.status,
    etag: response.headers.get("etag"),
    vary: response.headers.get("vary"),
    cacheControl: response.headers.get("cache-control"),
    contentType: response.headers.get("content-type"),
    text,
    json: text === "" ? undefined : parse(text),
  };
};

const readServer = (validators: JsonApiConfig.Validators) => {
  const { dispose, handler } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(Api).pipe(
      Layer.provide(ArticlesLive),
      Layer.provide(Middleware.layer),
      Layer.provide(
        JsonApiConfig.layer({
          conditionalRequests: { validators, cacheControl: "private, no-cache" },
        }),
      ),
      Layer.provide(layerPlatform),
    ),
  );
  onTestFinished(() => dispose());
  return (method: string, path: string, headers: Record<string, string> = {}) =>
    send(handler, method, path, headers);
};

const WriteApi = HttpApi.make("conditional-writes").add(
  Group.make(
    Article,
    Endpoint.update(Article, {
      preconditions: "required",
      error: [ApiError.NotFound, ApiError.DuplicateId],
    }),
    Endpoint.delete(Article, {
      preconditions: "optional",
      error: [ApiError.NotFound, ApiError.DuplicateId],
    }),
  ),
);

const writeServer = (validators: JsonApiConfig.Validators) => {
  const service = ResourceService.memory(Article, {
    notFound: (id): ApiError.NotFound | ApiError.DuplicateId =>
      new ApiError.NotFound({ detail: `Missing ${id}` }),
    conflict: (id) => new ApiError.DuplicateId({ id }),
    initial: [article],
  });
  const { dispose, handler } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(WriteApi).pipe(
      Layer.provide(ResourceService.layer(WriteApi, "articles", Article, service)),
      Layer.provide(Middleware.layer),
      Layer.provide(JsonApiConfig.layer({ conditionalRequests: { validators } })),
      Layer.provide(layerPlatform),
    ),
  );
  onTestFinished(() => dispose());
  return (method: string, path: string, body?: Schema.Json, headers: Record<string, string> = {}) =>
    send(handler, method, path, headers, body);
};

const update = (rev: string, title = "Updated") => ({
  data: {
    type: "articles",
    id: "1",
    attributes: { title, rev },
  },
});

const OverrideApi = HttpApi.make("conditional-overrides").add(
  Group.make(
    Article,
    Endpoint.get(Article).annotate(JsonApiConfig.Override, {
      conditionalRequests: { validators: "weak-body" },
    }),
    Endpoint.list(Article).annotate(JsonApiConfig.Override, {
      conditionalRequests: { validators: false },
    }),
    Endpoint.update(Article, {
      preconditions: "required",
      error: [ApiError.NotFound, ApiError.DuplicateId],
    }).annotate(JsonApiConfig.Override, { conditionalRequests: { validators: false } }),
  ),
);

const overrideServer = (validators: JsonApiConfig.Validators) => {
  const service = ResourceService.memory(Article, {
    notFound: (id): ApiError.NotFound | ApiError.DuplicateId =>
      new ApiError.NotFound({ detail: `Missing ${id}` }),
    conflict: (id) => new ApiError.DuplicateId({ id }),
    initial: [article],
  });
  const { dispose, handler } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(OverrideApi).pipe(
      Layer.provide(ResourceService.layer(OverrideApi, "articles", Article, service)),
      Layer.provide(Middleware.layer),
      Layer.provide(JsonApiConfig.layer({ conditionalRequests: { validators } })),
      Layer.provide(layerPlatform),
    ),
  );
  onTestFinished(() => dispose());
  return (method: string, path: string, body?: Schema.Json, headers: Record<string, string> = {}) =>
    send(handler, method, path, headers, body);
};

describe("conditional requests are off by default", () => {
  it("emits no validator and ignores preconditions", async () => {
    const read = readServer(false);
    const response = await read("GET", "/articles/1", { "if-none-match": "*" });
    expect(response.status).toBe(200);
    expect(response.etag).toBeNull();
    expect(response.cacheControl).toBeNull();

    const write = writeServer(false);
    expect((await write("PATCH", "/articles/1", update("2"))).status).toBe(200);
  });
});

describe("weak body validators", () => {
  it("hashes the projected body and answers If-None-Match with a bodyless 304", async () => {
    const read = readServer("weak-body");
    const first = await read("GET", "/articles/1?fields[articles]=title");
    expect(first.status).toBe(200);
    expect(first.etag).toMatch(/^W\/"[a-f0-9]{64}"$/);
    expect(first.cacheControl).toBe("private, no-cache");
    expect(first.vary).toBe("Accept");

    const revalidated = await read("GET", "/articles/1?fields[articles]=title", {
      "if-none-match": first.etag ?? "",
    });
    expect(revalidated.status).toBe(304);
    expect(revalidated.text).toBe("");
    expect(revalidated.etag).toBe(first.etag);
    expect(revalidated.vary).toBe("Accept");
    expect(revalidated.cacheControl).toBe("private, no-cache");
    expect(revalidated.contentType).toBeNull();

    const otherProjection = await read("GET", "/articles/1?fields[articles]=title,rev");
    expect(otherProjection.etag).not.toBe(first.etag);
  });

  it("supports lists, wildcards, collections and HEAD", async () => {
    const read = readServer("weak-body");
    const first = await read("GET", "/articles");
    expect(
      (await read("GET", "/articles", { "if-none-match": `"other", ${first.etag}` })).status,
    ).toBe(304);
    expect((await read("GET", "/articles", { "if-none-match": "*" })).status).toBe(304);

    const get = await read("GET", "/articles/1");
    const head = await read("HEAD", "/articles/1");
    expect(head.status).toBe(200);
    expect(head.etag).toBe(get.etag);
    expect((await read("HEAD", "/articles/1", { "if-none-match": head.etag ?? "" })).status).toBe(
      304,
    );
    expect((await read("GET", "/articles/1", { "if-none-match": "not-a-tag" })).status).toBe(200);
  });

  it("evaluates If-Match before If-None-Match", async () => {
    const read = readServer("weak-body");
    const first = await read("GET", "/articles/1");
    const response = await read("GET", "/articles/1", {
      "if-match": '"stale"',
      "if-none-match": first.etag ?? "",
    });
    expect(response.status).toBe(412);
    expect(response.json).toMatchObject({
      errors: [{ status: "412", code: "precondition_failed", source: { header: "if-match" } }],
    });
  });
});

describe("resource version validators", () => {
  it("uses a strong version tag on single reads and a weak tag on compound documents", async () => {
    const read = readServer("version");
    const single = await read("GET", "/articles/1");
    expect(single.etag).toBe('"1"');
    expect((await read("GET", "/articles/1", { "if-none-match": '"1"' })).status).toBe(304);
    expect(
      (
        await read("GET", "/articles/1", {
          "if-match": '"1"',
          "if-none-match": '"1"',
        })
      ).status,
    ).toBe(304);

    const compound = await read("GET", "/articles/1?include=author");
    expect(compound.etag).toMatch(/^W\/"[a-f0-9]{64}"$/);
    expect(
      (
        await read("GET", "/articles/1?include=author", {
          "if-none-match": compound.etag ?? "",
        })
      ).status,
    ).toBe(304);
  });

  it("answers a stale If-Match with 412 before considering If-None-Match", async () => {
    const read = readServer("version");
    const response = await read("GET", "/articles/1", {
      "if-match": '"stale"',
      "if-none-match": '"1"',
    });
    expect(response.status).toBe(412);
  });
});

describe("write preconditions", () => {
  it("answers 428 when a required validator is missing, without writing", async () => {
    const write = writeServer("version");
    const missing = await write("PATCH", "/articles/1", update("2"));
    expect(missing.status).toBe(428);
    expect(missing.json).toMatchObject({
      errors: [{ status: "428", code: "precondition_required", source: { header: "if-match" } }],
    });
    expect((await write("PATCH", "/articles/1", update("2"), { "if-match": '"1"' })).status).toBe(
      200,
    );
  });

  it("checks the current version atomically and accepts lists and wildcards", async () => {
    const write = writeServer("version");
    const stale = await write("PATCH", "/articles/1", update("2"), {
      "if-match": '"stale"',
      "if-none-match": "*",
    });
    expect(stale.status).toBe(412);

    expect(
      (
        await write("PATCH", "/articles/1", update("2"), {
          "if-match": '"stale", "1"',
        })
      ).status,
    ).toBe(200);
    expect((await write("DELETE", "/articles/1", undefined, { "if-match": '"1"' })).status).toBe(
      412,
    );
    expect((await write("DELETE", "/articles/1", undefined, { "if-match": "*" })).status).toBe(204);
  });

  it("rejects malformed and weak validators, and allows an optional delete without one", async () => {
    const write = writeServer("version");
    expect(
      (await write("PATCH", "/articles/1", update("2"), { "if-match": "not-a-tag" })).status,
    ).toBe(412);
    expect((await write("PATCH", "/articles/1", update("2"), { "if-match": 'W/"1"' })).status).toBe(
      412,
    );
    expect((await write("DELETE", "/articles/1")).status).toBe(204);
  });
});

describe("per-endpoint policy overrides", () => {
  it("enables a read while the api is off and disables required writes under a version policy", async () => {
    const off = overrideServer(false);
    const first = await off("GET", "/articles/1");
    expect(first.status).toBe(200);
    expect(first.etag).toMatch(/^W\//);
    expect(
      (await off("GET", "/articles/1", undefined, { "if-none-match": first.etag ?? "" })).status,
    ).toBe(304);

    const version = overrideServer("version");
    expect((await version("PATCH", "/articles/1", update("2"))).status).toBe(200);
    expect(
      (await version("PATCH", "/articles/1", update("3"), { "if-match": '"stale"' })).status,
    ).toBe(200);
  });

  it("disables a read while the api emits weak validators", async () => {
    const read = overrideServer("weak-body");
    const response = await read("GET", "/articles", undefined, { "if-none-match": "*" });
    expect(response.status).toBe(200);
    expect(response.etag).toBeNull();
  });
});

describe("conditional OpenAPI declarations", () => {
  it("documents request headers and 304/412/428 responses", () => {
    const read = OpenApi.fromApi(Api);
    const get = read.paths["/articles/{id}"]?.get;
    expect(get?.parameters.map((parameter) => parameter.name)).toEqual(
      expect.arrayContaining(["if-match", "if-none-match"]),
    );
    expect(get?.responses).toHaveProperty("304");

    const writes = OpenApi.fromApi(WriteApi);
    const updateOperation = writes.paths["/articles/{id}"]?.patch;
    expect(updateOperation?.parameters.map((parameter) => parameter.name)).toContain("if-match");
    expect(updateOperation?.responses).toHaveProperty("412");
    expect(updateOperation?.responses).toHaveProperty("428");
    const deleteOperation = writes.paths["/articles/{id}"]?.delete;
    expect(deleteOperation?.responses).toHaveProperty("412");
    expect(deleteOperation?.responses).not.toHaveProperty("428");
  });
});
