/**
 * `Extension.make`: what a declaration refuses, and integration tests of its
 * members and query parameters over an api served in process, negotiated and
 * not.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { McpProtocol, McpTest } from "effect/ai";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { expect, it } from "@effect/vitest";
import { describe } from "vite-plus/test";
import * as Atomic from "./Atomic.js";
import * as Client from "./Client.js";
import * as Document from "./Document.js";
import * as Endpoint from "./Endpoint.js";
import * as Extension from "./Extension.js";
import * as Group from "./Group.js";
import * as Handlers from "./Handlers.js";
import * as McpTools from "./McpTools.js";
import * as Middleware from "./Middleware.js";
import * as Query from "./Query.js";
import { layerPlatform } from "./Registry.js";
import * as Relationship from "./Relationship.js";
import * as Resource from "./Resource.js";
import { MEDIA_TYPE } from "./internal/media.js";

const VERSION = "https://example.com/ext/version";
const AUDIT = "https://example.com/ext/audit";

const Versioning = Extension.make({
  uri: VERSION,
  namespace: "version",
  members: {
    document: { count: Schema.Finite },
    resource: { id: Schema.String },
    relationship: { id: Schema.String },
  },
  query: { at: Schema.String },
});
const Audit = Extension.make({
  uri: AUDIT,
  namespace: "audit",
  members: { resource: { by: Schema.String } },
});

const Person = Resource.make("people", {
  attributes: { name: Schema.String },
  extensions: [Audit],
});
const Article = Resource.make("articles", {
  attributes: { title: Schema.String },
  relationships: { author: Relationship.one(() => Person, { writable: true }) },
  extensions: [Versioning],
});

const Tag = Resource.make("tags", { attributes: {} });

const person = Person.make({
  id: Person.Id.make("9"),
  attributes: { name: "Ada" },
  "audit:by": "root",
});
const article = Article.make({
  id: Article.Id.make("1"),
  attributes: { title: "Hello" },
  relationships: { author: { data: Person.ref("9"), "version:id": "r1" } },
  "version:id": "v1",
});

const Api = HttpApi.make("blog")
  .add(
    Group.make(
      Article,
      Endpoint.get(Article, { include: true }),
      Endpoint.list(Article, {
        success: (derived) => Document.extend(derived, { extensions: [Versioning] }),
        query: (derived) => Query.extend(derived, Versioning.query),
      }),
      Endpoint.create(Article),
      Endpoint.update(Article),
    ),
  )
  .add(Group.make("tags", Endpoint.get(Tag)))
  .add(Group.make("operations", Endpoint.operations([Article])));

const extensionMember = (value: { readonly "version:id"?: string }) =>
  value["version:id"] ?? "none";

// The api, which answers a write with the version the request sent in the
// title, and the headers each request carried.
const live = Layer.mergeAll(
  HttpApiBuilder.group(Api, "articles", (handlers) =>
    handlers
      .handle("get", () => Effect.succeed({ ...Handlers.data(article), included: [person] }))
      .handle("list", ({ query }) =>
        Effect.succeed({
          ...Handlers.collection([
            { ...article, attributes: { title: query["version:at"] ?? "now" } },
          ]),
          "version:count": 1,
        }),
      )
      .handle("create", ({ payload }) =>
        Effect.succeed(
          Handlers.data({ ...article, attributes: { title: extensionMember(payload.data) } }),
        ),
      )
      .handle("update", ({ payload }) =>
        Effect.succeed(
          Handlers.data({ ...article, attributes: { title: extensionMember(payload.data) } }),
        ),
      ),
  ),
  HttpApiBuilder.group(Api, "tags", (handlers) =>
    handlers.handle("get", () =>
      Effect.succeed(Handlers.data(Tag.make({ id: Tag.Id.make("1"), attributes: {} }))),
    ),
  ),
  HttpApiBuilder.group(Api, "operations", (handlers) =>
    handlers.handle("operations", () => Effect.succeed({ "atomic:results": [{ data: article }] })),
  ),
);

const app = HttpApiBuilder.layer(Api).pipe(
  Layer.provide(live),
  Layer.provide(Middleware.layer),
  Layer.provide(layerPlatform),
);

const served = Effect.fnUntraced(function* () {
  const requests = yield* Ref.make<ReadonlyArray<HttpClientRequest.HttpClientRequest>>([]);
  const handler = yield* HttpRouter.toHttpEffect(app);

  const httpClient = HttpClient.make((request) =>
    Ref.update(requests, Array.append(request)).pipe(
      Effect.andThen(
        handler.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromClientRequest(request),
          ),
          Effect.orDie,
        ),
      ),
      Effect.map((response) => HttpServerResponse.toClientResponse(response, { request })),
      Effect.scoped,
    ),
  );
  return { httpClient, requests };
});

interface Sent {
  readonly method?: "GET" | "POST" | "PATCH";
  readonly accept?: string;
  readonly contentType?: string;
  readonly body?: Schema.Json;
}

const ext = (...uris: ReadonlyArray<string>) => `${MEDIA_TYPE};ext="${uris.join(" ")}"`;
const text = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

// One request as written, and what came back.
const send = Effect.fnUntraced(function* (path: string, sent: Sent = {}) {
  const { httpClient } = yield* served();
  const { accept = MEDIA_TYPE, body, contentType = MEDIA_TYPE, method = "GET" } = sent;
  const request = HttpClientRequest.make(method)(`http://localhost${path}`).pipe(
    HttpClientRequest.setHeader("accept", accept),
  );
  const response = yield* httpClient.execute(
    body === undefined ? request : HttpClientRequest.bodyText(request, text(body), contentType),
  );

  return {
    status: response.status,
    type: response.headers["content-type"],
    body: yield* Effect.flatMap(response.json, Schema.decodeUnknownEffect(Schema.Json)),
  };
});

const author = { type: "people", id: "9" };
const createBody = {
  data: {
    type: "articles",
    attributes: { title: "Hi" },
    relationships: { author: { data: author } },
  },
};

describe("Extension.make", () => {
  const declare = (options: { readonly uri?: string; readonly namespace?: string }) =>
    Extension.make({ uri: VERSION, namespace: "version", ...options });

  it("refuses a namespace, member or parameter name the specification doesn't allow", () => {
    expect(() => declare({ namespace: "my-version" })).toThrow(/namespace "my-version"/);
    expect(() => declare({ namespace: "" })).toThrow(/namespace ""/);
    expect(() =>
      Extension.make({
        uri: VERSION,
        namespace: "version",
        members: { relationship: { "a:b": Schema.String } },
      }),
    ).toThrow(/the relationship member "a:b" is not a legal member name/);
    expect(() =>
      Extension.make({ uri: VERSION, namespace: "version", query: { asOf: Schema.String } }),
    ).toThrow(/the query parameter "asOf" must be made only of a-z/);
  });

  it("refuses a uri the ext parameter can't list", () => {
    expect(() => declare({ uri: "version" })).toThrow(/absolute URI/);
    expect(() => declare({ uri: "https://example.com/a b" })).toThrow(/absolute URI/);
  });

  it("refuses two extensions of one namespace on a resource", () => {
    const other = Extension.make({ uri: AUDIT, namespace: "version" });
    expect(() =>
      Resource.make("notes", { attributes: {}, extensions: [Versioning, other] }),
    ).toThrow(/share the namespace "version"/);
  });

  it("keeps a resource's extensions through extend and annotate", () => {
    const Note = Resource.annotate(Resource.extend(Article, "notes", { extensions: [Audit] }), {
      title: "Note",
    });
    const members = ["version:id", "audit:by"];
    expect(Record.keys(Note.fields)).toEqual(expect.arrayContaining(members));
    expect(Record.keys(Note.updatePayload.fields.data.fields)).toEqual(
      expect.arrayContaining(members),
    );
  });
});

describe("an extension's members in a response", () => {
  it.effect("are left out of a response that didn't ask for the extension", () =>
    Effect.gen(function* () {
      const one = yield* send("/articles/1?include=author");
      expect(one).toMatchObject({ status: 200, type: MEDIA_TYPE });
      expect(text(one.body)).not.toMatch(/version:|audit:/);
      const many = yield* send("/articles");
      expect(text(many.body)).not.toMatch(/version:/);
    }),
  );

  it.effect("are sent at every level, and named in the content type, when it did", () =>
    Effect.gen(function* () {
      const one = yield* send("/articles/1?include=author", { accept: ext(VERSION, AUDIT) });
      expect(one.type).toBe(ext(VERSION, AUDIT));
      expect(one.body).toMatchObject({
        data: { "version:id": "v1", relationships: { author: { "version:id": "r1" } } },
        included: [{ "audit:by": "root" }],
      });
      const many = yield* send("/articles", { accept: ext(VERSION) });
      expect(many.body).toMatchObject({ "version:count": 1, data: [{ "version:id": "v1" }] });
    }),
  );

  it.effect("are sent for the extensions asked for alone", () =>
    Effect.gen(function* () {
      const one = yield* send("/articles/1?include=author", { accept: ext(AUDIT) });
      expect(one.type).toBe(ext(AUDIT));
      expect(one.body).toMatchObject({ included: [{ "audit:by": "root" }] });
      expect(text(one.body)).not.toMatch(/version:/);
    }),
  );

  it.effect("follow the Accept instance weighted highest that the endpoint supports", () =>
    Effect.gen(function* () {
      const type = (accept: string) =>
        Effect.map(send("/articles/1", { accept }), ({ type }) => type);
      expect(yield* type(`${ext(VERSION)};q=0.5, ${MEDIA_TYPE}`)).toBe(MEDIA_TYPE);
      expect(yield* type(`${ext("https://example.com/other")}, ${ext(VERSION)};q=0.5`)).toBe(
        ext(VERSION),
      );
      expect(yield* type(`${MEDIA_TYPE};charset=utf-8, ${ext(VERSION)}`)).toBe(ext(VERSION));
      expect(yield* type(`${ext(VERSION)};q=0, ${MEDIA_TYPE};q=0.1`)).toBe(MEDIA_TYPE);
    }),
  );

  it.effect("join the atomic extension's in the results of its operations", () =>
    Effect.gen(function* () {
      const operation = {
        op: "update",
        data: { type: "articles", id: "1", "version:id": "v1" },
      };
      const operations = (type: string, accept: string) =>
        send("/operations", {
          method: "POST",
          accept,
          contentType: type,
          body: { "atomic:operations": [operation] },
        });
      const both = ext(Atomic.EXTENSION_URI, VERSION);
      const applied = yield* operations(both, both);
      expect(applied).toMatchObject({
        status: 200,
        type: both,
        body: { "atomic:results": [{ data: { "version:id": "v1" } }] },
      });
      const plain = yield* operations(both, Atomic.MEDIA_TYPE);
      expect(plain.type).toBe(Atomic.MEDIA_TYPE);
      expect(text(plain.body)).not.toMatch(/version:/);
      const refused = yield* operations(Atomic.MEDIA_TYPE, both);
      expect(refused).toMatchObject({
        status: 400,
        body: { errors: [{ source: { pointer: "/atomic:operations/0/data/version:id" } }] },
      });
    }),
  );
});

describe("an extension's members in a request", () => {
  const versioned = {
    data: {
      ...createBody.data,
      "version:id": "v7",
      relationships: { author: { data: author, "version:id": "r7" } },
    },
  };

  it.effect("reach the handler when Content-Type names the extension", () =>
    Effect.gen(function* () {
      const created = yield* send("/articles", {
        method: "POST",
        contentType: ext(VERSION),
        body: versioned,
      });
      expect(created).toMatchObject({
        status: 201,
        type: MEDIA_TYPE,
        body: { data: { attributes: { title: "v7" } } },
      });
    }),
  );

  it.effect("are a 400 naming each when it doesn't, whatever Accept asks for", () =>
    Effect.gen(function* () {
      const refused = yield* send("/articles", {
        method: "POST",
        accept: ext(VERSION),
        body: versioned,
      });
      expect(refused).toMatchObject({
        status: 400,
        type: MEDIA_TYPE,
        body: {
          errors: [
            { status: "400", source: { pointer: "/data/version:id" } },
            { source: { pointer: "/data/relationships/author/version:id" } },
          ],
        },
      });
      expect(text(refused.body)).toContain(VERSION);
    }),
  );

  it.effect("a query parameter needs either header to name the extension", () =>
    Effect.gen(function* () {
      const refused = yield* send("/articles?version:at=v1");
      expect(refused).toMatchObject({
        status: 400,
        body: { errors: [{ source: { parameter: "version:at" } }] },
      });
      const answered = yield* send("/articles?version:at=v1", { accept: ext(VERSION) });
      expect(answered).toMatchObject({
        status: 200,
        body: { data: [{ attributes: { title: "v1" } }] },
      });
    }),
  );

  it.effect("an extension the endpoint doesn't declare is a 415 or a 406", () =>
    Effect.gen(function* () {
      const created = yield* send("/articles", {
        method: "POST",
        contentType: ext("https://example.com/other"),
        body: createBody,
      });
      expect(created.status).toBe(415);
      expect((yield* send("/tags/1", { accept: ext(VERSION) })).status).toBe(406);
    }),
  );
});

describe("Client", () => {
  it.effect("names the extensions of the endpoint it calls, and of no other", () =>
    Effect.gen(function* () {
      const { httpClient, requests } = yield* served();
      const client = yield* Client.makeWith(Api, { httpClient, baseUrl: "http://localhost" });
      const created = yield* client.articles.create({
        payload: {
          data: {
            type: "articles",
            attributes: { title: "Hi" },
            relationships: { author: { data: Person.ref("9") } },
            "version:id": "v7",
          },
        },
      });
      expect(created.data["version:id"]).toBe("v1");
      expect(created.data.attributes.title).toBe("v7");
      const listed = yield* client.articles.list({ query: { "version:at": "v1" } });
      expect(listed["version:count"]).toBe(1);
      yield* client.tags.get({ params: { id: Tag.Id.make("1") }, query: {} });
      const accepts = (yield* Ref.get(requests)).map(({ headers }) => headers["accept"]);
      const preferring = `${ext(VERSION, AUDIT)}, ${MEDIA_TYPE};q=0.9`;
      expect(accepts).toEqual([preferring, preferring, MEDIA_TYPE]);
    }),
  );

  it("takes an extension wherever it takes a URI", () => {
    expect(Client.mediaType({ extensions: [Versioning, Atomic.EXTENSION_URI] })).toBe(
      ext(VERSION, Atomic.EXTENSION_URI),
    );
  });
});

describe("McpTools", () => {
  it.effect("names the extensions of the endpoint a tool calls", () =>
    Effect.gen(function* () {
      const client = yield* McpTest.makeClient(McpTools.fromApi(Api, app).layer, {
        protocols: [McpProtocol.v2025_11_25],
      });
      const read = yield* client.callTool({
        name: "get_resource",
        arguments: { type: "articles", id: "1" },
      });
      expect(read).toMatchObject({
        structuredContent: { document: { data: { "version:id": "v1" } } },
      });
    }).pipe(Effect.scoped),
  );
});
