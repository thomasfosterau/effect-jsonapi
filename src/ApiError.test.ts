import { it } from "@effect/vitest";
import { assert, describe, expect, expectTypeOf } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ApiError from "./ApiError.js";
import * as Document from "./Document.js";

class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
  status: 404,
  code: "not_found",
  title: "Resource not found",
  fields: { id: Schema.String },
  detail: (entry) => `Article ${entry.id} not found`,
}) {}

class TitleTaken extends ApiError.make<TitleTaken>()("TitleTaken", {
  status: 409,
  fields: { title: Schema.String },
}) {}

class RateLimited extends ApiError.make<RateLimited>()("RateLimited", {
  status: 429,
  title: "Too Many Requests",
}) {}

describe("ApiError.make", () => {
  it.effect("creates a yieldable tagged error class", () =>
    Effect.gen(function* () {
      const error = new ArticleNotFound({ id: "42" });
      expect(error._tag).toBe("ArticleNotFound");
      expect(error.id).toBe("42");
      expect(error).toBeInstanceOf(Error);

      // usable in Effect error channels with catchTag
      const recovered = yield* Effect.fail(new ArticleNotFound({ id: "42" })).pipe(
        Effect.catchTag("ArticleNotFound", (articleNotFound) =>
          Effect.succeed(`caught ${articleNotFound.id}`),
        ),
      );
      expect(recovered).toBe("caught 42");
    }),
  );

  it("exposes status / code / title statics", () => {
    expect(ArticleNotFound.status).toBe(404);
    expect(ArticleNotFound.code).toBe("not_found");
    expect(ArticleNotFound.title).toEqual(Option.some("Resource not found"));
  });

  it("defaults code to the snake_cased tag", () => {
    expect(TitleTaken.code).toBe("title_taken");
    expect(RateLimited.code).toBe("rate_limited");
  });

  it("encodes to a spec-compliant JSON:API error document", () => {
    const wire = Schema.encodeUnknownSync(ArticleNotFound.wire)(new ArticleNotFound({ id: "42" }));
    expect(wire).toEqual({
      errors: [
        {
          status: "404",
          code: "not_found",
          title: "Resource not found",
          detail: "Article 42 not found",
          meta: { id: "42" },
        },
      ],
    });
  });

  it("decodes a JSON:API error document back into an instance of the class", () => {
    const document = {
      errors: [
        {
          status: "404",
          code: "not_found",
          title: "Resource not found",
          detail: "Article 42 not found",
          meta: { id: "42" },
        },
      ],
    };
    const error = Schema.decodeSync(ArticleNotFound.wire)(document);
    expect(error).toBeInstanceOf(ArticleNotFound);
    expect(error.id).toBe("42");
  });

  it("round-trips errors without fields", () => {
    const wire = Schema.encodeUnknownSync(RateLimited.wire)(new RateLimited());
    expect(wire).toEqual({
      errors: [{ status: "429", code: "rate_limited", title: "Too Many Requests" }],
    });
    const error = Schema.decodeSync(RateLimited.wire)(wire);
    expect(error).toBeInstanceOf(RateLimited);
  });

  it("memoizes the wire schema per class", () => {
    expect(ArticleNotFound.wire).toBe(ArticleNotFound.wire);
  });

  it("types the wire schema's Type as the error class", () => {
    expectTypeOf<typeof ArticleNotFound.wire.Type>().toEqualTypeOf<ArticleNotFound>();
  });
});

describe("standard errors", () => {
  it("declares the content-negotiation and bad-request errors", () => {
    expect(ApiError.BadRequest.status).toBe(400);
    expect(ApiError.NotAcceptable.status).toBe(406);
    expect(ApiError.UnsupportedMediaType.status).toBe(415);
    expect(ApiError.Standard).toHaveLength(3);
  });

  it("BadRequest carries an optional detail", () => {
    const wire = Schema.encodeUnknownSync(ApiError.BadRequest.wire)(
      new ApiError.BadRequest({ detail: "missing data member" }),
    );
    expect(wire).toEqual({
      errors: [
        {
          status: "400",
          code: "bad_request",
          title: "Bad Request",
          detail: "missing data member",
        },
      ],
    });
  });

  it("BadRequest decodes a document carrying detail on the error object but no meta", () => {
    // the schema-error middleware's source-bearing 400s, and any other server's
    const decoded = Schema.decodeSync(ApiError.BadRequest.wire)({
      errors: [
        {
          status: "400",
          code: "bad_request",
          title: "Bad Request",
          detail: 'Unknown filter field "body"',
          source: { parameter: "filter[body]" },
        },
      ],
    });
    expect(decoded).toBeInstanceOf(ApiError.BadRequest);
    expect(decoded.detail).toBe('Unknown filter field "body"');
    // without detail anywhere the field is simply absent
    expect(
      Schema.decodeSync(ApiError.BadRequest.wire)({
        errors: [{ status: "400", code: "bad_request" }],
      }).detail,
    ).toBeUndefined();
  });

  it("BadRequest omits detail, and an empty meta, when not provided", () => {
    const wire = Schema.encodeUnknownSync(ApiError.BadRequest.wire)(new ApiError.BadRequest({}));
    expect(wire).toEqual({
      errors: [{ status: "400", code: "bad_request", title: "Bad Request" }],
    });
    // and it decodes back
    expect(Schema.decodeSync(ApiError.BadRequest.wire)(wire)).toBeInstanceOf(ApiError.BadRequest);
  });

  it("UnsupportedMediaType encodes to a 415 error document", () => {
    const wire = Schema.encodeUnknownSync(ApiError.UnsupportedMediaType.wire)(
      new ApiError.UnsupportedMediaType(),
    );
    expect(wire).toEqual({
      errors: [{ status: "415", code: "unsupported_media_type", title: "Unsupported Media Type" }],
    });
  });

  it("Forbidden and Conflict are available for application use", () => {
    expect(ApiError.Forbidden.status).toBe(403);
    expect(ApiError.Conflict.status).toBe(409);
  });
});

describe("ApiError.make source", () => {
  class SlugTaken extends ApiError.make<SlugTaken>()("SlugTaken", {
    status: 409,
    fields: { slug: Schema.String },
    detail: (entry) => `The slug "${entry.slug}" is already in use`,
    source: { pointer: Document.pointer.attribute("slug") },
  }) {}

  class BadFilter extends ApiError.make<BadFilter>()("BadFilter", {
    status: 400,
    fields: { field: Schema.String },
    source: (entry) => ({ parameter: `filter[${entry.field}]` }),
  }) {}

  class NoSource extends ApiError.make<NoSource>()("NoSource", {
    status: 400,
    fields: { detail: Schema.String },
  }) {}

  it("emits a constant source into the error object", () => {
    const wire = Schema.encodeUnknownSync(SlugTaken.wire)(new SlugTaken({ slug: "hello-world" }));
    expect(wire.errors[0]?.source).toEqual({ pointer: "/data/attributes/slug" });
  });

  it("emits a per-instance source computed from the (encoded) fields", () => {
    const first = Schema.encodeUnknownSync(BadFilter.wire)(new BadFilter({ field: "body" }));
    const second = Schema.encodeUnknownSync(BadFilter.wire)(new BadFilter({ field: "title" }));
    expect(first.errors[0]?.source).toEqual({ parameter: "filter[body]" });
    expect(second.errors[0]?.source).toEqual({ parameter: "filter[title]" });
  });

  it("omits source entirely when not declared", () => {
    const wire = Schema.encodeUnknownSync(NoSource.wire)(new NoSource({ detail: "x" }));
    expect(wire.errors[0]?.source).toBeUndefined();
  });

  it("leaves an absent optional field out of meta and round-trips it", () => {
    class MaybePointed extends ApiError.make<MaybePointed>()("MaybePointed", {
      status: 404,
      fields: { id: Schema.String, pointer: Schema.optionalKey(Schema.String) },
      source: (entry) =>
        Option.map(Option.fromUndefinedOr(entry.pointer), (pointer) => ({ pointer })),
    }) {}

    const bare = Schema.encodeSync(MaybePointed.wire)(new MaybePointed({ id: "1" }));
    expect(bare.errors[0]?.meta).toEqual({ id: "1" });
    expect(bare.errors[0]?.source).toBeUndefined();
    expect(Schema.decodeSync(MaybePointed.wire)(bare)).toEqual(new MaybePointed({ id: "1" }));

    const pointed = Schema.encodeSync(MaybePointed.wire)(
      new MaybePointed({ id: "1", pointer: "/data" }),
    );
    expect(pointed.errors[0]?.meta).toEqual({ id: "1", pointer: "/data" });
    expect(pointed.errors[0]?.source).toEqual({ pointer: "/data" });
  });

  it("round-trips a field name containing a literal / through source.pointer and back", () => {
    class WeirdFieldTaken extends ApiError.make<WeirdFieldTaken>()("WeirdFieldTaken", {
      status: 409,
      fields: { field: Schema.String },
      source: (entry) => ({ pointer: Document.pointer.attribute(entry.field) }),
    }) {}

    const wire = Schema.encodeUnknownSync(WeirdFieldTaken.wire)(
      new WeirdFieldTaken({ field: "a/b" }),
    );
    const source = wire.errors[0]?.source;
    expect(source).toEqual({ pointer: "/data/attributes/a~1b" });
    assert(source !== undefined && "pointer" in source);
    expect(Document.parsePointer(source.pointer)).toEqual(
      Option.some({ _tag: "attribute", name: "a/b" }),
    );
  });
});

describe("query-parameter errors", () => {
  it("UnsupportedIncludePath encodes source.parameter, the requested path and the includable set", () => {
    const error = new ApiError.UnsupportedIncludePath({
      path: "author.employer",
      includablePaths: ["author", "comments", "comments.author"],
    });
    const wire = Schema.encodeUnknownSync(ApiError.UnsupportedIncludePath.wire)(error);
    expect(wire).toEqual({
      errors: [
        {
          status: "400",
          code: "unsupported.include-path",
          title: "Unsupported Include Path",
          detail:
            'Include path "author.employer" is not supported; supported paths: author, comments, comments.author',
          source: { parameter: "include" },
          meta: {
            path: "author.employer",
            includablePaths: ["author", "comments", "comments.author"],
          },
        },
      ],
    });
  });

  it("UnsupportedIncludePath meta round-trips through the wire schema", () => {
    const original = new ApiError.UnsupportedIncludePath({
      path: "publisher",
      includablePaths: ["author"],
    });
    const wire = Schema.encodeUnknownSync(ApiError.UnsupportedIncludePath.wire)(original);
    const decoded = Schema.decodeSync(ApiError.UnsupportedIncludePath.wire)(wire);
    expect(decoded).toBeInstanceOf(ApiError.UnsupportedIncludePath);
    expect(decoded.path).toBe("publisher");
    expect(decoded.includablePaths).toEqual(["author"]);
  });

  it("UnsupportedIncludePath reports an empty includable set readably", () => {
    const error = new ApiError.UnsupportedIncludePath({ path: "author", includablePaths: [] });
    const wire = Schema.encodeUnknownSync(ApiError.UnsupportedIncludePath.wire)(error);
    expect(wire.errors[0]?.detail).toBe(
      'Include path "author" is not supported; supported paths: (none)',
    );
  });

  it("UnsupportedIncludeDepth encodes source.parameter, the requested path, the depth cap and the includable set", () => {
    const error = new ApiError.UnsupportedIncludeDepth({
      path: "comments.author.employer",
      maxDepth: 2,
      includablePaths: ["author", "comments", "comments.author"],
    });
    const wire = Schema.encodeUnknownSync(ApiError.UnsupportedIncludeDepth.wire)(error);
    expect(wire).toEqual({
      errors: [
        {
          status: "400",
          code: "unsupported.include-depth",
          title: "Unsupported Include Depth",
          detail:
            'Include path "comments.author.employer" exceeds the maximum include depth of 2; supported paths: author, comments, comments.author',
          source: { parameter: "include" },
          meta: {
            path: "comments.author.employer",
            maxDepth: 2,
            includablePaths: ["author", "comments", "comments.author"],
          },
        },
      ],
    });
  });

  it("UnsupportedIncludeDepth meta round-trips through the wire schema", () => {
    const original = new ApiError.UnsupportedIncludeDepth({
      path: "a.b.c",
      maxDepth: 2,
      includablePaths: ["a", "a.b"],
    });
    const wire = Schema.encodeUnknownSync(ApiError.UnsupportedIncludeDepth.wire)(original);
    const decoded = Schema.decodeSync(ApiError.UnsupportedIncludeDepth.wire)(wire);
    expect(decoded).toBeInstanceOf(ApiError.UnsupportedIncludeDepth);
    expect(decoded.path).toBe("a.b.c");
    expect(decoded.maxDepth).toBe(2);
    expect(decoded.includablePaths).toEqual(["a", "a.b"]);
  });

  it("UnsupportedIncludeDepth's detail says (none) for an empty includable set", () => {
    const error = new ApiError.UnsupportedIncludeDepth({
      path: "a.b",
      maxDepth: 1,
      includablePaths: [],
    });
    const wire = Schema.encodeUnknownSync(ApiError.UnsupportedIncludeDepth.wire)(error);
    expect(wire.errors[0]?.detail).toBe(
      'Include path "a.b" exceeds the maximum include depth of 1; supported paths: (none)',
    );
  });

  it("UnsupportedSortField encodes source.parameter, the requested field and the sortable set", () => {
    const error = new ApiError.UnsupportedSortField({
      field: "internalScore",
      sortableFields: ["title", "createdAt"],
    });
    const wire = Schema.encodeUnknownSync(ApiError.UnsupportedSortField.wire)(error);
    expect(wire).toEqual({
      errors: [
        {
          status: "400",
          code: "unsupported.sort-field",
          title: "Unsupported Sort Field",
          detail: 'Sort field "internalScore" is not supported; supported fields: title, createdAt',
          source: { parameter: "sort" },
          meta: { field: "internalScore", sortableFields: ["title", "createdAt"] },
        },
      ],
    });
  });

  it("UnsupportedSortField meta round-trips through the wire schema", () => {
    const original = new ApiError.UnsupportedSortField({
      field: "score",
      sortableFields: ["title"],
    });
    const wire = Schema.encodeUnknownSync(ApiError.UnsupportedSortField.wire)(original);
    const decoded = Schema.decodeSync(ApiError.UnsupportedSortField.wire)(wire);
    expect(decoded).toBeInstanceOf(ApiError.UnsupportedSortField);
    expect(decoded.field).toBe("score");
    expect(decoded.sortableFields).toEqual(["title"]);
  });

  it("UnsupportedFieldsetMember encodes source.parameter, the type, requested member and attributes", () => {
    const error = new ApiError.UnsupportedFieldsetMember({
      type: "articles",
      field: "internalNotes",
      attributes: ["title", "body"],
    });
    const wire = Schema.encodeUnknownSync(ApiError.UnsupportedFieldsetMember.wire)(error);
    expect(wire).toEqual({
      errors: [
        {
          status: "400",
          code: "unsupported.fieldset",
          title: "Unsupported Fieldset Member",
          detail:
            'Field "internalNotes" is not a supported attribute of "articles"; supported attributes: title, body',
          source: { parameter: "fields[articles]" },
          meta: { type: "articles", field: "internalNotes", attributes: ["title", "body"] },
        },
      ],
    });
    // The parameter names the rejected type, not a fixed `fields[articles]`.
    expect(
      ApiError.toDocument(
        new ApiError.UnsupportedFieldsetMember({ type: "people", field: "x", attributes: [] }),
      ).errors[0]?.source,
    ).toEqual({ parameter: "fields[people]" });
  });

  it("UnsupportedFieldsetMember meta round-trips through the wire schema", () => {
    const original = new ApiError.UnsupportedFieldsetMember({
      type: "articles",
      field: "secret",
      attributes: ["title"],
    });
    const wire = Schema.encodeUnknownSync(ApiError.UnsupportedFieldsetMember.wire)(original);
    const decoded = Schema.decodeSync(ApiError.UnsupportedFieldsetMember.wire)(wire);
    expect(decoded).toBeInstanceOf(ApiError.UnsupportedFieldsetMember);
    expect(decoded.type).toBe("articles");
    expect(decoded.field).toBe("secret");
    expect(decoded.attributes).toEqual(["title"]);
  });

  it("QueryParameterErrors carries all four query-parameter errors", () => {
    expect(ApiError.QueryParameterErrors).toHaveLength(4);
    expect(ApiError.QueryParameterErrors).toContain(ApiError.UnsupportedIncludePath);
    expect(ApiError.QueryParameterErrors).toContain(ApiError.UnsupportedIncludeDepth);
    expect(ApiError.QueryParameterErrors).toContain(ApiError.UnsupportedSortField);
    expect(ApiError.QueryParameterErrors).toContain(ApiError.UnsupportedFieldsetMember);
  });
});

describe("ApiError.toDocument", () => {
  it("encodes an error instance to a JSON:API error document, no HttpApi", () => {
    const document = ApiError.toDocument(new ArticleNotFound({ id: "42" }));
    expect(document).toEqual({
      errors: [
        {
          status: "404",
          code: "not_found",
          title: "Resource not found",
          detail: "Article 42 not found",
          meta: { id: "42" },
        },
      ],
    });
  });

  it("works for a standard error (e.g. for a content-negotiation failure)", () => {
    expect(ApiError.toDocument(new ApiError.UnsupportedMediaType())).toEqual({
      errors: [{ status: "415", code: "unsupported_media_type", title: "Unsupported Media Type" }],
    });
    expect(ApiError.toDocument(new ApiError.BadRequest({ detail: "bad query" }))).toEqual({
      errors: [
        {
          status: "400",
          code: "bad_request",
          title: "Bad Request",
          detail: "bad query",
        },
      ],
    });
  });

  it("throws when given a value that is not an ApiError instance", () => {
    // @ts-expect-error: deliberately ill-typed, to reach the runtime check.
    expect(() => ApiError.toDocument({ notAnError: true })).toThrow();
  });

  it("brands every make() instance, and isApiError recognises exactly those", () => {
    class Teapot extends ApiError.make<Teapot>()("Teapot", { status: 418 }) {}
    expect(ApiError.isApiError(new Teapot())).toBe(true);
    expect(ApiError.isApiError(new ApiError.Forbidden({}))).toBe(true);
    // a tagged error that is not an ApiError.make class
    class Plain extends Schema.TaggedError<Plain, { readonly brand: unique symbol }>()(
      "Plain",
      {},
    ) {}
    expect(ApiError.isApiError(new Plain())).toBe(false);
    expect(ApiError.isApiError({ _tag: "NotFound" })).toBe(false);
    expect(ApiError.isApiError(null)).toBe(false);
    // the brand is never an encoded field
    expect(ApiError.toDocument(new Teapot()).errors[0]).not.toHaveProperty("meta");
    // a decoded error is an instance, so it carries the brand too
    const decoded = Schema.decodeUnknownSync(Teapot.wire)(ApiError.toDocument(new Teapot()));
    expect(ApiError.isApiError(decoded)).toBe(true);
  });
});

describe("ApiError.make id, links and meta", () => {
  const TYPE = "https://jsonapi.org/profiles/ethanresnick/cursor-pagination/max-size-exceeded";

  const PageMeta = Schema.Struct({ page: Schema.Struct({ maxSize: Schema.Int }) });

  class MaxSizeExceeded extends ApiError.make<MaxSizeExceeded>()("MaxSizeExceeded", {
    status: 400,
    fields: { maxSize: Schema.Int, traceId: Schema.String },
    id: (entry) => entry.traceId,
    links: { type: TYPE },
    meta: (entry) => ({ page: { maxSize: entry.maxSize }, traceId: entry.traceId }),
    fromMeta: (meta) => ({
      maxSize: Option.getOrUndefined(Schema.decodeUnknownOption(PageMeta)(meta))?.page.maxSize,
      traceId: meta.traceId,
    }),
    source: { parameter: "page[size]" },
  }) {}

  it("writes the id, links and shaped meta", () => {
    const document = ApiError.toDocument(new MaxSizeExceeded({ maxSize: 100, traceId: "t-1" }));
    expect(Schema.encodeSync(ApiError.WireDocument)(document)).toEqual({
      errors: [
        {
          id: "t-1",
          links: { type: TYPE },
          status: "400",
          code: "max_size_exceeded",
          source: { parameter: "page[size]" },
          meta: { page: { maxSize: 100 }, traceId: "t-1" },
        },
      ],
    });
  });

  it("round-trips through the wire with fromMeta", () => {
    const wire = Schema.encodeUnknownSync(MaxSizeExceeded.wire)(
      new MaxSizeExceeded({ maxSize: 100, traceId: "t-1" }),
    );
    const error = Schema.decodeSync(MaxSizeExceeded.wire)(wire);
    expect(error).toBeInstanceOf(MaxSizeExceeded);
    expect(error.maxSize).toBe(100);
    expect(error.traceId).toBe("t-1");
  });

  it("reads a field back by name when meta keeps it and fromMeta is absent", () => {
    class Hidden extends ApiError.make<Hidden>()("Hidden", {
      status: 409,
      fields: { reason: Schema.String },
      links: (entry) => ({ about: `/errors/${entry.reason}` }),
      meta: (entry) => ({ reason: entry.reason, extra: true }),
    }) {}
    const wire = Schema.encodeUnknownSync(Hidden.wire)(new Hidden({ reason: "dup" }));
    expect(wire).toMatchObject({ errors: [{ links: { about: "/errors/dup" } }] });
    expect(Schema.decodeSync(Hidden.wire)(wire).reason).toBe("dup");
  });

  it("leaves meta out when the function returns None", () => {
    class Quiet extends ApiError.make<Quiet>()("Quiet", {
      status: 403,
      fields: { internal: Schema.optionalKey(Schema.String) },
      meta: () => Option.none(),
    }) {}
    expect(Schema.encodeUnknownSync(Quiet.wire)(new Quiet({ internal: "x" }))).toEqual({
      errors: [{ status: "403", code: "quiet" }],
    });
  });
});
