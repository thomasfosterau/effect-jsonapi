import { assert, describe, expect, it, onTestFinished } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as ErrorReporter from "effect/ErrorReporter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Tracer from "effect/Tracer";
import { Headers, HttpRouter } from "effect/http";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api";
import { NotAcceptable, toDocument, UnsupportedMediaType } from "./ApiError.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import type { ContentNegotiation } from "./Middleware.js";
import {
  acceptIsAcceptable,
  contentTypeIsAcceptable,
  layer,
  layerHostNegotiated,
  negotiate,
  SchemaErrors,
  schemaError,
  schemaErrorDocument,
  Span,
} from "./Middleware.js";
import * as Query from "./Query.js";
import * as Relationship from "./Relationship.js";
import { make as Resource } from "./Resource.js";
import { layerPlatform } from "./Registry.js";
import { SERVER_ERROR } from "./ServerErrors.js";
import { MEDIA_TYPE } from "./internal/media.js";
import { stringify } from "./internal/json.js";

describe("contentTypeIsAcceptable", () => {
  it("accepts a missing or plain JSON:API content type", () => {
    expect(contentTypeIsAcceptable(undefined)).toBe(true);
    expect(contentTypeIsAcceptable(MEDIA_TYPE)).toBe(true);
  });

  it("rejects the JSON:API media type with non ext/profile parameters", () => {
    expect(contentTypeIsAcceptable(`${MEDIA_TYPE}; charset=utf-8`)).toBe(false);
  });

  it("leaves other content types to the downstream decoder", () => {
    expect(contentTypeIsAcceptable("application/json; charset=utf-8")).toBe(true);
  });

  it("splits the media type parameter list positionally at q, same as Accept", () => {
    expect(contentTypeIsAcceptable(`${MEDIA_TYPE};q=0.8`)).toBe(true);
    expect(contentTypeIsAcceptable(`${MEDIA_TYPE};q=0.8;foo=bar`)).toBe(true);
    expect(contentTypeIsAcceptable(`${MEDIA_TYPE};charset=utf-8;q=0.8`)).toBe(false);
  });
});

describe("acceptIsAcceptable", () => {
  it("accepts wildcards and the bare media type", () => {
    expect(acceptIsAcceptable("*/*")).toBe(true);
    expect(acceptIsAcceptable(MEDIA_TYPE)).toBe(true);
  });

  it("rejects when every JSON:API instance carries bad parameters", () => {
    expect(acceptIsAcceptable(`${MEDIA_TYPE}; charset=utf-8`)).toBe(false);
  });

  it("lets no wildcard lift the 406 for parameterised JSON:API instances", () => {
    expect(acceptIsAcceptable(`${MEDIA_TYPE};charset=utf-8, */*`)).toBe(false);
    expect(acceptIsAcceptable(`application/*, ${MEDIA_TYPE};charset=utf-8`)).toBe(false);
    // a clean instance beside the wildcard still serves
    expect(acceptIsAcceptable(`${MEDIA_TYPE};charset=utf-8, ${MEDIA_TYPE}, */*`)).toBe(true);
  });

  it("refuses a wildcard weighted q=0", () => {
    expect(acceptIsAcceptable("*/*;q=0")).toBe(false);
    expect(acceptIsAcceptable("text/html, application/*;q=0")).toBe(false);
    expect(acceptIsAcceptable("*/*;q=0.1")).toBe(true);
  });

  it("treats q as the entry's weight, not a media type parameter", () => {
    expect(acceptIsAcceptable(`${MEDIA_TYPE};q=0.9`)).toBe(true);
    expect(acceptIsAcceptable(`${MEDIA_TYPE};q=1`)).toBe(true);
    // whitespace before the parameter name
    expect(acceptIsAcceptable(`${MEDIA_TYPE}; q=1`)).toBe(true);
    // a weight of exactly zero is an explicit refusal, not a bad parameter
    expect(acceptIsAcceptable(`${MEDIA_TYPE};q=0`)).toBe(false);
    expect(acceptIsAcceptable(`${MEDIA_TYPE};q=0.000`)).toBe(false);
    expect(acceptIsAcceptable(`${MEDIA_TYPE};q=1.0`)).toBe(true);
  });

  // A q outside the RFC 9110 qvalue grammar is the default weight, as
  // in `Negotiation` — never a refusal, so never a 406 on its own.
  it.each(["abc", "", "0x0", "-1", "-0", "1e-9", "2", "1.0001", ".5", '"0"'])(
    "treats q=%s, outside the RFC 9110 qvalue grammar, as the default weight — acceptable",
    (query) => {
      expect(acceptIsAcceptable(`${MEDIA_TYPE};q=${query}`)).toBe(true);
    },
  );

  it("still refuses a well-formed q=0 beside a malformed q on another range", () => {
    expect(acceptIsAcceptable(`${MEDIA_TYPE};q=0, text/html;q=abc`)).toBe(false);
    expect(acceptIsAcceptable(`${MEDIA_TYPE};q=0, ${MEDIA_TYPE};q=2`)).toBe(true);
  });

  it("does not let a malformed q excuse a disallowed media type parameter", () => {
    expect(acceptIsAcceptable(`${MEDIA_TYPE};charset=utf-8;q=abc`)).toBe(false);
  });

  it("weighs each Accept entry independently — a low-weight JSON:API instance is still acceptable", () => {
    expect(acceptIsAcceptable(`text/html;q=0.9, ${MEDIA_TYPE};q=0.8`)).toBe(true);
    expect(acceptIsAcceptable(`${MEDIA_TYPE}, text/html;q=0.9`)).toBe(true);
  });

  it("splits the media type parameter list positionally at q", () => {
    // one media type parameter (profile) plus a weight: acceptable
    expect(acceptIsAcceptable(`${MEDIA_TYPE};profile="https://example.com/p";q=0.8`)).toBe(true);
    // no media type parameters — everything after q is an accept-extension
    // parameter and must not be checked against the ext/profile whitelist
    expect(acceptIsAcceptable(`${MEDIA_TYPE};q=0.8;foo=bar`)).toBe(true);
    // a real bad media type parameter (before q) is still rejected
    expect(acceptIsAcceptable(`${MEDIA_TYPE};charset=utf-8;q=0.8`)).toBe(false);
  });
});

describe("Middleware.negotiate", () => {
  // The verdict's error, for `toBeInstanceOf`; `undefined` when there is none.
  const verdict = (...args: Parameters<typeof negotiate>) =>
    Option.getOrUndefined(negotiate(...args));

  it("returns None for an acceptable request", () => {
    expect(negotiate({})).toEqual(Option.none());
    expect(negotiate({ "content-type": MEDIA_TYPE, accept: MEDIA_TYPE })).toEqual(Option.none());
    expect(negotiate({ accept: "*/*" })).toEqual(Option.none());
  });

  it("reads a web Headers and an effect Headers alike", () => {
    const headers = new globalThis.Headers({ "Content-Type": `${MEDIA_TYPE}; charset=utf-8` });
    expect(verdict(headers)).toBeInstanceOf(UnsupportedMediaType);
    expect(verdict(Headers.fromInput(headers))).toBeInstanceOf(UnsupportedMediaType);
    expect(negotiate(new globalThis.Headers({ Accept: MEDIA_TYPE }))).toEqual(Option.none());
  });

  it("returns a 415 UnsupportedMediaType for a bad content type", () => {
    const error = verdict({ "content-type": `${MEDIA_TYPE}; charset=utf-8` });
    expect(error).toBeInstanceOf(UnsupportedMediaType);
    expect(error?._tag).toBe("UnsupportedMediaType");
    expect(UnsupportedMediaType.status).toBe(415);
  });

  it("returns a 406 NotAcceptable for a bad accept header", () => {
    const error = verdict({ accept: `${MEDIA_TYPE}; charset=utf-8` });
    expect(error).toBeInstanceOf(NotAcceptable);
    expect(error?._tag).toBe("NotAcceptable");
    expect(NotAcceptable.status).toBe(406);
  });

  it("admits a malformed q but still 406s a well-formed q=0", () => {
    expect(negotiate({ accept: `${MEDIA_TYPE};q=abc` })).toEqual(Option.none());
    expect(negotiate({ accept: `${MEDIA_TYPE};q=2` })).toEqual(Option.none());
    expect(verdict({ accept: `${MEDIA_TYPE};q=0` })).toBeInstanceOf(NotAcceptable);
  });

  it("checks content type before accept (415 wins)", () => {
    const error = verdict({
      "content-type": `${MEDIA_TYPE}; charset=utf-8`,
      accept: `${MEDIA_TYPE}; charset=utf-8`,
    });
    expect(error).toBeInstanceOf(UnsupportedMediaType);
  });

  it("honours supported extensions", () => {
    const ext = "https://jsonapi.org/ext/atomic";
    expect(
      negotiate({ "content-type": `${MEDIA_TYPE}; ext="${ext}"` }, { extensions: [ext] }),
    ).toEqual(Option.none());
    expect(verdict({ "content-type": `${MEDIA_TYPE}; ext="${ext}"` })).toBeInstanceOf(
      UnsupportedMediaType,
    );
  });

  it("applies the extension list to the Accept header too", () => {
    const ext = "https://jsonapi.org/ext/atomic";
    expect(negotiate({ accept: `${MEDIA_TYPE}; ext="${ext}"` }, { extensions: [ext] })).toEqual(
      Option.none(),
    );
    expect(verdict({ accept: `${MEDIA_TYPE}; ext="${ext}"` })).toBeInstanceOf(NotAcceptable);
  });

  it("composes with ApiError.toDocument to render the spec error body", () => {
    const error = negotiate({ "content-type": `${MEDIA_TYPE}; charset=utf-8` });
    assert(Option.isSome(error));
    expect(error.value).toBeInstanceOf(UnsupportedMediaType);
    expect(toDocument(error.value)).toEqual({
      errors: [{ status: "415", code: "unsupported_media_type", title: "Unsupported Media Type" }],
    });
  });
});

describe("Middleware.schemaError", () => {
  it("renders the JSON:API 400 for each request part", () => {
    expect(toDocument(schemaError("Query"))).toEqual({
      errors: [
        {
          status: "400",
          code: "bad_request",
          title: "Bad Request",
          detail: "Request query failed validation",
        },
      ],
    });
    expect(schemaError("Payload").detail).toBe("Request payload failed validation");
    expect(schemaError("Params").detail).toBe("Request params failed validation");
  });
});

describe("Middleware.schemaErrorDocument", () => {
  const failure = (schema: Schema.Codec<unknown, unknown>, input: Schema.Json) => {
    const result = Schema.decodeResult(schema)(input, {
      errors: "all",
    });
    assert(Result.isFailure(result), "expected a failure");
    return result.failure;
  };
  // The error-object `source` members these cases assert on.
  interface ErrorSource {
    readonly parameter?: string;
    readonly header?: string;
    readonly pointer?: string;
  }
  // The allow-lists a rejection publishes under `meta`.
  type ErrorMeta = Readonly<Record<string, ReadonlyArray<string>>>;
  const bad = (detail: string, source: ErrorSource) => ({
    status: "400",
    code: "bad_request",
    title: "Bad Request",
    detail,
    source,
  });

  it("names a query parameter, re-bracketing a nested path and dropping list indices", () => {
    const Query = Schema.Struct({
      page: Schema.Struct({ limit: Schema.FiniteFromString }),
      sort: Schema.Array(Schema.Literals(["a", "b"])),
    });
    expect(
      schemaErrorDocument("Query", failure(Query, { page: { limit: "x" }, sort: ["a", "c"] })),
    ).toEqual({
      errors: [
        bad("Expected a finite number", { parameter: "page[limit]" }),
        bad('Expected "a" | "b"', { parameter: "sort" }),
      ],
    });
    // a grammar key is already one segment
    const issue = new SchemaIssue.Pointer(
      ["filter[age][gt]"],
      new SchemaIssue.InvalidValue({ message: "nope" }),
    );
    expect(schemaErrorDocument("Query", issue)).toEqual({
      errors: [bad("nope", { parameter: "filter[age][gt]" })],
    });
    // segments after a list index are inside the decoded value, not the wire key
    const inside = new SchemaIssue.Pointer(
      ["sort", 0, "field"],
      new SchemaIssue.InvalidValue({ message: "nope" }),
    );
    expect(schemaErrorDocument("Query", inside)).toEqual({
      errors: [bad("nope", { parameter: "sort" })],
    });
  });

  it("carries the schema's published vocabulary as `meta` (include paths, sortable fields)", () => {
    const Person = Resource("people", { attributes: { name: Schema.String } });
    const Article = Resource("articles", {
      attributes: { title: Schema.String, createdAt: Schema.String },
      relationships: { author: Relationship.one(() => Person) },
    });
    const ListQuery = Query.schema(Article, {
      include: true,
      fields: false,
      sort: ["title", "createdAt"],
    });
    const withMeta = (detail: string, parameter: string, meta: ErrorMeta) => ({
      ...bad(detail, { parameter }),
      meta,
    });
    // the comma grammar and the repeated-key spelling both reach the same annotation
    expect(schemaErrorDocument("Query", failure(ListQuery, { include: "author,nope" }))).toEqual({
      errors: [withMeta('Expected "author"', "include", { includablePaths: ["author"] })],
    });
    expect(
      schemaErrorDocument("Query", failure(ListQuery, { include: ["author", "nope"] })),
    ).toEqual({
      errors: [withMeta('Expected "author"', "include", { includablePaths: ["author"] })],
    });
    expect(schemaErrorDocument("Query", failure(ListQuery, { sort: "-nope" }))).toEqual({
      errors: [
        withMeta('Expected "title" | "createdAt"', "sort", {
          sortableFields: ["title", "createdAt"],
        }),
      ],
    });
    // a schema that publishes nothing renders no `meta` member at all
    const errors = schemaErrorDocument(
      "Query",
      failure(Schema.Struct({ limit: Schema.FiniteFromString }), { limit: "x" }),
    ).errors;
    expect(errors[0] !== undefined && "meta" in errors[0]).toBe(false);
  });

  it("names a path parameter and a header", () => {
    const Params = Schema.Struct({ id: Schema.String });
    expect(schemaErrorDocument("Params", failure(Params, { id: 1 }))).toEqual({
      errors: [bad("Expected string", { parameter: "id" })],
    });
    expect(schemaErrorDocument("Headers", failure(Params, {}))).toEqual({
      errors: [bad("Missing key", { header: "id" })],
    });
  });

  it("points into a body with a JSON Pointer", () => {
    const Body = Schema.Struct({
      data: Schema.Struct({
        attributes: Schema.Struct({ title: Schema.NonEmptyString, "a/b~c": Schema.String }),
      }),
    });
    expect(
      schemaErrorDocument(
        "Payload",
        failure(Body, { data: { attributes: { title: "", "a/b~c": 1 } } }),
      ),
    ).toEqual({
      errors: [
        bad("Expected a value with a length of at least 1", { pointer: "/data/attributes/title" }),
        bad("Expected string", { pointer: "/data/attributes/a~1b~0c" }),
      ],
    });
  });

  it("falls back to the single-error document when no source can be derived", () => {
    expect(
      schemaErrorDocument(
        "Query",
        failure(Schema.Struct({ limit: Schema.String }), "not an object"),
      ),
    ).toEqual(toDocument(schemaError("Query")));
    expect(schemaErrorDocument("Payload", failure(Schema.String, 1))).toEqual(
      toDocument(schemaError("Payload")),
    );
  });
});

// ---------------------------------------------------------------------------
// Host-negotiated apis: the endpoint constructors without the package's §5
// ---------------------------------------------------------------------------

const Article = Resource("articles", { attributes: { title: Schema.NonEmptyString } });

const Api = HttpApi.make("blog").add(
  Group.make(
    Article,
    Endpoint.get(Article),
    Endpoint.list(Article, { page: Query.Page.Offset, sort: true }),
  ),
);

const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
  handlers
    .handle("get", ({ params }) =>
      Effect.succeed({ data: Article.make({ id: params.id, attributes: { title: "Hello" } }) }),
    )
    .handle("list", () => Effect.succeed({ data: [] })),
);

// Drives the api as a real web handler, so arbitrary request headers reach the
// middleware exactly as they would in production.
const request = async (
  middlewareLayer: Layer.Layer<ContentNegotiation | SchemaErrors>,
  url: string,
  headers: Record<string, string> = {},
) => {
  // The api layer also advertises the platform services (`FileSystem`,
  // `HttpPlatform`, …) that multipart and file responses would need; none of
  // these endpoints use them, so the registry's no-op platform discharges them.
  const appLayer = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(ArticlesLive),
    Layer.provide(middlewareLayer),
    Layer.provide(layerPlatform),
  );

  const { dispose, handler } = HttpRouter.toWebHandler(appLayer);
  onTestFinished(() => dispose());
  const response = await handler(new Request(url, { headers }));
  return { status: response.status, body: await response.json() };
};

// Like `request`, but provides a recording `Tracer` (the pattern the `effect`
// package itself uses to test spans — see `Tracer.make`/`Tracer.NativeSpan`)
// and returns every span it captured, so a test can assert on the names and
// attributes the middleware attaches.
const requestTraced = async (
  middlewareLayer: Layer.Layer<ContentNegotiation | SchemaErrors>,
  url: string,
  headers: Record<string, string> = {},
) => {
  const spans: Array<Tracer.NativeSpan> = [];
  const recordingTracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });

  const appLayer = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(ArticlesLive),
    Layer.provide(middlewareLayer),
    Layer.provide(layerPlatform),
    Layer.provide(Layer.succeed(Tracer.Tracer, recordingTracer)),
  );

  const { dispose, handler } = HttpRouter.toWebHandler(appLayer);
  onTestFinished(() => dispose());
  const response = await handler(new Request(url, { headers }));
  return { status: response.status, body: await response.json(), spans };
};

describe("Middleware.layer and a malformed Accept weight", () => {
  const url = "http://localhost/articles/1";

  it.each(["", "abc", "2", "-1", ".5"])(
    "answers 200 to a lone range weighted q=%s",
    async (query) => {
      const response = await request(layer, url, { accept: `${MEDIA_TYPE};q=${query}` });
      expect(response.status).toBe(200);
      expect(response.body.data).toMatchObject({ type: "articles", id: "1" });
    },
  );

  it("still answers 406 to a lone range weighted q=0", async () => {
    expect((await request(layer, url, { accept: `${MEDIA_TYPE};q=0` })).status).toBe(406);
  });
});

describe("Middleware.layerHostNegotiated", () => {
  const url = "http://localhost/articles/1";

  it("skips §5 for an Accept header the package's own negotiation would reject", async () => {
    // A host that admits `application/json` for its api: the live middleware
    // 406s it after the host's hook already accepted it.
    const withPackageNegotiation = await request(layer, url, { accept: "application/json" });
    expect(withPackageNegotiation.status).toBe(406);

    const hostNegotiated = await request(layerHostNegotiated, url, { accept: "application/json" });
    expect(hostNegotiated.status).toBe(200);
    expect(hostNegotiated.body.data).toMatchObject({ type: "articles", id: "1" });
  });

  it("skips §5 for a content type the package's own negotiation would reject", async () => {
    const contentType = `${MEDIA_TYPE}; charset=utf-8`;
    expect((await request(layer, url, { "content-type": contentType })).status).toBe(415);
    expect((await request(layerHostNegotiated, url, { "content-type": contentType })).status).toBe(
      200,
    );
  });

  it("keeps the JSON:API 400s — only content negotiation is delegated", async () => {
    const bad = "http://localhost/articles?page[limit]=not-a-number";
    const hostNegotiated = await request(layerHostNegotiated, bad);
    expect(hostNegotiated.status).toBe(400);
    expect(hostNegotiated.body).toEqual({
      errors: [
        {
          status: "400",
          code: "bad_request",
          title: "Bad Request",
          detail: "Expected a finite number",
          source: { parameter: "page[limit]" },
        },
      ],
    });
    // byte-identical to what the fully-negotiating layer returns
    expect(hostNegotiated).toEqual(await request(layer, bad));
  });

  it("names the whole parameter for a failure inside a decoded value", async () => {
    // the sort codec fails at ["sort", 0, "field"]; the wire key is `sort`
    const response = await request(layer, "http://localhost/articles?sort=nope");
    expect(response.status).toBe(400);
    expect(response.body.errors).toHaveLength(1);
    expect(response.body.errors[0].source).toEqual({ parameter: "sort" });
  });

  it("serves ordinary JSON:API requests identically to Middleware.layer", async () => {
    const headers = { accept: MEDIA_TYPE };
    expect(await request(layerHostNegotiated, url, headers)).toEqual(
      await request(layer, url, headers),
    );
  });
});

// ---------------------------------------------------------------------------
// Tracing: the negotiate and schemaError spans
// ---------------------------------------------------------------------------

describe("tracing", () => {
  const url = "http://localhost/articles/1";

  it("emits Span.negotiate with an accepted outcome for a clean request", async () => {
    const { spans, status } = await requestTraced(layer, url);
    expect(status).toBe(200);
    const span = spans.find((nativeSpan) => nativeSpan.name === Span.negotiate);
    expect(span).toBeDefined();
    expect(span?.attributes.get("jsonapi.negotiation.outcome")).toBe("accepted");
    expect(span?.attributes.has("jsonapi.negotiation.rule")).toBe(false);
    expect(span?.status._tag).toBe("Ended");
  });

  it("tags Span.negotiate with the content_type rule on a 415", async () => {
    const contentType = `${MEDIA_TYPE}; charset=utf-8`;
    const { spans, status } = await requestTraced(layer, url, { "content-type": contentType });
    expect(status).toBe(415);
    const span = spans.find((nativeSpan) => nativeSpan.name === Span.negotiate);
    expect(span?.attributes.get("jsonapi.negotiation.outcome")).toBe("rejected");
    expect(span?.attributes.get("jsonapi.negotiation.rule")).toBe("content_type");
    // the raw header value is never captured as an attribute
    assert(span !== undefined);
    expect(stringify([...span.attributes.values()])).not.toContain("charset");
  });

  it("tags Span.negotiate with the accept rule on a 406", async () => {
    const accept = `${MEDIA_TYPE}; charset=utf-8`;
    const { spans, status } = await requestTraced(layer, url, { accept });
    expect(status).toBe(406);
    const span = spans.find((nativeSpan) => nativeSpan.name === Span.negotiate);
    expect(span?.attributes.get("jsonapi.negotiation.outcome")).toBe("rejected");
    expect(span?.attributes.get("jsonapi.negotiation.rule")).toBe("accept");
  });

  it("emits Span.schemaError tagged by the failing request part, with no decode detail attached", async () => {
    const { spans, status } = await requestTraced(
      layer,
      "http://localhost/articles?page[limit]=not-a-number",
    );
    expect(status).toBe(400);
    const span = spans.find((nativeSpan) => nativeSpan.name === Span.schemaError);
    expect(span).toBeDefined();
    expect(span?.attributes.get("jsonapi.request_part")).toBe("Query");
    // only the fixed request-part enum is attached — never the offending
    // parameter name, the decode failure message, or anything else per-request
    assert(span !== undefined);
    expect([...span.attributes.keys()]).toEqual(["jsonapi.request_part"]);
    expect(stringify([...span.attributes.values()])).not.toContain("limit");
  });

  it("does not emit Span.schemaError for a request that never fails validation", async () => {
    const { spans, status } = await requestTraced(layer, url);
    expect(status).toBe(200);
    expect(spans.some((span) => span.name === Span.schemaError)).toBe(false);
  });

  it("adds no layer and changes no response when nothing provides a Tracer", async () => {
    // every other test in this file drives `layer` / `layerHostNegotiated`
    // without providing a Tracer at all — spans are still created (against
    // the default no-op-exporting native tracer) but nothing about the
    // request/response behavior depends on one being supplied.
    const traced = await requestTraced(layer, url);
    const untraced = await request(layer, url);
    expect(untraced.status).toBe(traced.status);
    expect(untraced.body).toEqual(traced.body);
  });
});

// ---------------------------------------------------------------------------
// Response-side schema failures are server bugs, not client 400s
// ---------------------------------------------------------------------------

describe("layerSchemaErrors() and response encoding", () => {
  // `{ data: [] }` for a single-resource `get`: a success the endpoint's own
  // schema rejects, so HttpApi fails while *encoding the response* — the
  // `HttpApiSchemaError` it raises then carries `kind: "Body"`, whereas a bad
  // request body is `kind: "Payload"`.
  const MisencodingApi = HttpApi.make("misencoding").add(
    Group.make(Article, Endpoint.get(Article), Endpoint.create(Article)),
  );
  const MisencodingLive = HttpApiBuilder.group(MisencodingApi, "articles", (handlers) =>
    handlers
      .handle("get", () =>
        // @ts-expect-error: the point of the test — a success the endpoint's schema rejects.
        Effect.succeed({ data: [] }),
      )
      .handle("create", ({ payload }) =>
        Effect.succeed({
          data: Article.make({ id: Article.Id.make("1"), attributes: payload.data.attributes }),
        }),
      ),
  );

  // A raw endpoint whose declared response header its handler gets wrong, so
  // the failure is `kind: "ResponseHeaders"` — the other response-side kind.
  const HeaderApi = HttpApi.make("misencoded-header").add(
    HttpApiGroup.make("counts").add(
      HttpApiEndpoint.get("count", "/count", {
        success: HttpApiSchema.WithHeaders(Schema.String, { "x-count": Schema.NonEmptyString }),
      }).middleware(SchemaErrors),
    ),
  );
  const HeaderLive = HttpApiBuilder.group(HeaderApi, "counts", (handlers) =>
    handlers.handle("count", () =>
      Effect.succeed(HttpApiSchema.withHeaders({ body: "ok", headers: { "x-count": "" } })),
    ),
  );

  const MisencodingApp = HttpApiBuilder.layer(MisencodingApi).pipe(Layer.provide(MisencodingLive));
  const HeaderApp = HttpApiBuilder.layer(HeaderApi).pipe(Layer.provide(HeaderLive));

  const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

  // Serves one request with the live middleware, a recording error reporter
  // and a recording tracer, returning what each of them saw.
  const serve = async (
    input: Request,
    app: typeof MisencodingApp | typeof HeaderApp = MisencodingApp,
  ) => {
    const reports: Array<{ readonly error: Error; readonly severity: string }> = [];
    const spans: Array<Tracer.NativeSpan> = [];
    const recordingTracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const appLayer = app.pipe(
      Layer.provide(layer),
      Layer.provide(
        ErrorReporter.layer([
          ErrorReporter.make(({ error, severity }) => reports.push({ error, severity })),
        ]),
      ),
      Layer.provide(Layer.succeed(Tracer.Tracer, recordingTracer)),
      Layer.provide(layerPlatform),
    );
    const { dispose, handler } = HttpRouter.toWebHandler(appLayer);
    const response = await handler(input).finally(dispose);
    // Read the body as text and parse it only when there is one, so a wrong
    // status (an empty 400, say) surfaces as a status mismatch rather than as
    // a JSON parse error.
    const text = await response.text();
    return {
      status: response.status,
      contentType: response.headers.get("content-type"),
      body: text === "" ? undefined : decodeJson(text),
      reports,
      spans,
    };
  };

  it("answers a success its own schema rejects with a JSON:API 500, not a client 400", async () => {
    const response = await serve(new Request("http://localhost/articles/1"));
    expect(response.status).toBe(500);
    expect(response.contentType).toContain(MEDIA_TYPE);
    expect(response.body).toEqual(SERVER_ERROR.toDocument());
    // no request part failed, so no request-validation span either
    expect(response.spans.some((span) => span.name === Span.schemaError)).toBe(false);
  });

  it("reports the encode failure as a server error", async () => {
    const { reports } = await serve(new Request("http://localhost/articles/1"));
    expect(reports.map(({ severity }) => severity)).toEqual(["Error"]);
    expect(reports.map(({ error }) => error.message)).toEqual([expect.stringContaining("(Body)")]);
    // the original `HttpApiSchemaError` is kept as the reported error's cause
    expect(reports.map(({ error }) => error)).toEqual([
      expect.objectContaining({
        _tag: "effect-jsonapi/ResponseEncodeError",
        cause: expect.objectContaining({ _tag: "HttpApiSchemaError", kind: "Body" }),
      }),
    ]);
  });

  it("treats a response header its own schema rejects the same way", async () => {
    const response = await serve(new Request("http://localhost/count"), HeaderApp);
    expect(response.status).toBe(500);
    expect(response.body).toEqual(SERVER_ERROR.toDocument());
    expect(response.reports.map((report) => report.severity)).toEqual(["Error"]);
    expect(response.reports.map((report) => report.error)).toEqual([
      expect.objectContaining({
        _tag: "effect-jsonapi/ResponseEncodeError",
        cause: expect.objectContaining({ _tag: "HttpApiSchemaError", kind: "ResponseHeaders" }),
      }),
    ]);
  });

  it("still answers a malformed request body with the JSON:API 400", async () => {
    const response = await serve(
      new Request("http://localhost/articles", {
        method: "POST",
        headers: { "content-type": MEDIA_TYPE },
        body: '{ "data": { "type": "articles", "attributes": { "title": "" } } }',
      }),
    );
    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      errors: [
        {
          status: "400",
          code: "bad_request",
          title: "Bad Request",
          detail: "Expected a value with a length of at least 1",
          source: { pointer: "/data/attributes/title" },
        },
      ],
    });
    const span = response.spans.find((nativeSpan) => nativeSpan.name === Span.schemaError);
    expect(span?.attributes.get("jsonapi.request_part")).toBe("Payload");
    // a client error is the caller's mistake, not the server's: nothing is reported
    expect(response.reports).toEqual([]);
  });
});
