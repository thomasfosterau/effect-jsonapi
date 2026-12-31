/**
 * One-shot JSON:API error declarations.
 *
 * {@link make} produces a tagged error class — usable with `Effect.fail`,
 * `Effect.catchTag`, `yield*` — whose wire encoding is a spec-compliant
 * JSON:API error document carrying the declared HTTP status:
 *
 * ```ts skip-type-checking
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   code: "not_found",
 *   title: "Resource not found",
 *   fields: { id: Schema.String },
 *   detail: (e) => `Article ${e.id} not found`
 * }) {}
 *
 * // in a handler:           Effect.fail(new ArticleNotFound({ id }))
 * // on the wire:            { "errors": [{ "status": "404", "code": "not_found", ... }] }
 * // in a client:            Effect.catchTag("ArticleNotFound", ...)
 * ```
 *
 * The declared `fields` are round-tripped through the error object's `meta`
 * member, so clients can reconstruct the typed error from the wire document.
 *
 * `source` (identifying which part of the request an error is about) can be
 * declared too — constant, or a function of the fields for a per-instance
 * pointer/parameter/header. See {@link Config.source} and
 * `Document.pointer` for building `source.pointer` values.
 *
 * @since 0.1.0
 */
import * as Record from "effect/Record";
import type * as Cause from "effect/Cause";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Types from "effect/Types";
import * as Effect from "effect/Effect";
import * as ErrorReporter from "effect/ErrorReporter";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { ErrorDocument, ErrorLinks, ErrorObject, type NoMembers } from "./Document.js";
import type { ErrorSource } from "./Document.js";
import { MEDIA_TYPE } from "./internal/media.js";
import { definedMember, someMember } from "./internal/members.js";
import { declarationError } from "./internal/errors.js";
import { serviceFree } from "./internal/schemaExt.js";

/**
 * The wire document schema every {@link make} error encodes to.
 *
 * @since 0.1.0
 * @category schemas
 */
export const WireDocument = ErrorDocument(ErrorObject);

/**
 * The brand every {@link make} error instance carries, which
 * {@link isApiError} and {@link Any} recognise.
 *
 * @since 0.20.0
 * @category symbols
 */
export const TypeId: unique symbol = Symbol.for("@thomasfosterau/effect-jsonapi/ApiError");

/**
 * The type of {@link TypeId}.
 *
 * @since 0.20.0
 * @category symbols
 */
export type TypeId = typeof TypeId;

/**
 * An instance of any {@link make} error class: a tagged, yieldable error that
 * carries the {@link TypeId} brand, and so encodes to a JSON:API error
 * document through its class's `wire` schema ({@link toDocument}).
 *
 * @example
 * ```ts
 * import { ApiError } from "@thomasfosterau/effect-jsonapi"
 * import { strictEqual } from "node:assert"
 *
 * const error: ApiError.Any = new ApiError.Conflict({ detail: "Title taken" })
 * strictEqual(ApiError.toDocument(error).errors[0]?.status, "409")
 * ```
 *
 * @since 0.20.0
 * @category models
 */
export interface Any extends Cause.YieldableError {
  readonly _tag: string;
  readonly [TypeId]: TypeId;
}

/**
 * Whether a value is an instance of a {@link make} error class: the guard a
 * framework hook uses on a value it caught before rendering it with
 * {@link toDocument}.
 *
 * @example
 * ```ts
 * import { ApiError } from "@thomasfosterau/effect-jsonapi"
 * import { strictEqual } from "node:assert"
 *
 * const caught: unknown = new ApiError.Forbidden({})
 * strictEqual(ApiError.isApiError(caught), true)
 * strictEqual(ApiError.isApiError(new Error("boom")), false)
 * ```
 *
 * @since 0.20.0
 * @category guards
 */
export const isApiError = (input: unknown): input is Any =>
  Predicate.hasProperty(input, TypeId) && input[TypeId] === TypeId;

/**
 * The endpoint error schema of an error class: decodes a JSON:API error
 * document into an instance of the class (and back). The class is this
 * schema itself, so `wire` returns the class; this type names its document
 * encoding, which the class's own type does not spell.
 *
 * @since 0.1.0
 * @category models
 */
export interface Wire<
  Self,
  Tag extends string,
  Fields extends Schema.Struct.Fields,
> extends Schema.decodeTo<
  Schema.Class<Self, Schema.TaggedStruct<Tag, Fields>, Any>,
  typeof WireDocument
> {}

/**
 * The class returned by {@link make}: a `Schema.TaggedError` augmented
 * with the JSON:API error metadata and the derived wire schema.
 *
 * @since 0.1.0
 * @category models
 */
export interface ApiErrorClass<
  Self,
  Tag extends string,
  Fields extends Schema.Struct.Fields,
> extends Schema.Class<Self, Schema.TaggedStruct<Tag, Fields>, Any> {
  /** The HTTP status this error responds with. */
  readonly status: number;
  /** The JSON:API error `code` (application-specific identifier). */
  readonly code: string;
  /** The JSON:API error `title`: `Some` when declared, `None` otherwise. */
  readonly title: Option.Option<string>;
  /**
   * The endpoint error schema: an instance of this class on the Effect side,
   * a JSON:API error document on the wire, annotated with the HTTP status and
   * the JSON:API media type. It is the class itself, which can be passed as
   * an `error` wherever `HttpApiEndpoint` or `HttpApiMiddleware.Service`
   * takes one; `wire` is kept for code that names the document type.
   */
  readonly wire: Wire<Self, Tag, Fields>;
}

/**
 * Configuration for a JSON:API error declaration.
 *
 * @since 0.1.0
 * @category models
 */
export interface Config<Fields extends Schema.Struct.Fields> {
  /** HTTP status code for this error response (e.g. 404, 409, 422). */
  readonly status: number;
  /**
   * JSON:API error `code`: an application-specific identifier, stable across
   * occurrences. Defaults to the snake_cased tag.
   */
  readonly code?: string;
  /** JSON:API error `title`: a human-readable summary, constant across occurrences. */
  readonly title?: string;
  /**
   * Typed fields carried by the error. Round-tripped through the error
   * object's `meta` member so clients can reconstruct the error.
   */
  readonly fields?: Fields;
  /**
   * JSON:API error `detail`: a human-readable explanation specific to this
   * occurrence. Either a constant string or a function of the (encoded)
   * fields, returning the detail, or an `Option` of it when an occurrence may
   * carry none (`(e) => Option.fromUndefinedOr(e.reason)`).
   */
  readonly detail?:
    | string
    | ((fields: Schema.Struct.Encoded<NoInfer<Fields>>) => string | Option.Option<string>);
  /**
   * JSON:API error `source`: identifies what in the request caused this
   * error — `source.pointer` (a JSON Pointer into the request document, e.g.
   * `/data/attributes/title` — build one with `Document.pointer`),
   * `source.parameter` (a query parameter name) or `source.header` (a header
   * name).
   *
   * Either a constant (the same source on every occurrence) or a function of
   * the (encoded) fields — the usual case, since e.g. a validation error's
   * pointer depends on which field failed — returning the source, or an
   * `Option` of it when an occurrence may carry none.
   */
  readonly source?:
    | ErrorSource
    | ((
        fields: Schema.Struct.Encoded<NoInfer<Fields>>,
      ) => ErrorSource | Option.Option<ErrorSource>);
  /**
   * JSON:API error `id`: a unique identifier for this occurrence, such as a
   * correlation or trace id. A function of the (encoded) fields, returning
   * the id or an `Option` of it; usually read from a field the error
   * carries (`id: (e) => e.traceId`).
   *
   * @since 0.23.0
   */
  readonly id?: (fields: Schema.Struct.Encoded<NoInfer<Fields>>) => string | Option.Option<string>;
  /**
   * JSON:API error `links`: `type`, a link identifying the kind of error
   * (the way a profile names its errors), and `about`, details of this
   * occurrence. In their wire form (strings or link objects), either
   * constant or a function of the (encoded) fields.
   *
   * @since 0.23.0
   */
  readonly links?:
    | typeof ErrorLinks.Encoded
    | ((
        fields: Schema.Struct.Encoded<NoInfer<Fields>>,
      ) => typeof ErrorLinks.Encoded | Option.Option<typeof ErrorLinks.Encoded>);
  /**
   * The error object's `meta`, as a function of the (encoded) fields.
   * Defaults to the fields themselves, which is how a client reconstructs
   * the error. With `meta` set, a field is read back from the `meta` member
   * of its own name when present; give `fromMeta` to read fields from a
   * differently shaped `meta`.
   *
   * @since 0.23.0
   */
  readonly meta?: (
    fields: Schema.Struct.Encoded<NoInfer<Fields>>,
  ) =>
    | Record.ReadonlyRecord<string, unknown>
    | Option.Option<Record.ReadonlyRecord<string, unknown>>;
  /**
   * The inverse of `meta`: the error's encoded fields from a decoded error
   * object's `meta`, for a client to reconstruct the error. Defaults to
   * reading each field from the `meta` member of its name.
   *
   * @since 0.23.0
   */
  readonly fromMeta?: (
    meta: Record.ReadonlyRecord<string, unknown>,
  ) => Record.ReadonlyRecord<string, unknown>;
}

// A concrete `Self` for the base class below: `Schema.TaggedError`'s `Self`
// is only meaningful at the user's `extends` clause.
interface ApiErrorSelf {}

const snakeCase = (tag: string): string =>
  tag
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .toLowerCase();

// A `detail` or `source` as a config declares it — absent, a value, or an
// `Option` of one — as an `Option`.
const maybe = <A>(
  value: A | Option.Option<Exclude<A, undefined>>,
): Option.Option<Exclude<A, undefined>> =>
  Option.isOption(value) ? value : Option.fromUndefinedOr(value);

// The tagged struct an error class is built over, with its encoding: a JSON:API
// error document carrying this error's status and code. The class itself is
// then the endpoint error schema, so it encodes to (and decodes from) the
// document wherever a schema is expected.
// The encoded fields of an error, erased over its declared fields.
type Encoded = Schema.Struct.Encoded<Schema.Struct.Fields>;

const wireStruct = (options: {
  readonly tag: string;
  readonly fields: Schema.Struct.Fields;
  readonly status: number;
  readonly code: string;
  readonly title: Option.Option<string>;
  readonly detail: (fields: Encoded) => Option.Option<string>;
  readonly source: (fields: Encoded) => Option.Option<ErrorSource>;
  readonly id: (fields: Encoded) => Option.Option<string>;
  readonly links: (fields: Encoded) => Option.Option<ErrorLinks>;
  readonly meta: Option.Option<
    (fields: Encoded) => Option.Option<Record.ReadonlyRecord<string, unknown>>
  >;
  readonly fromMeta: Option.Option<
    (meta: Record.ReadonlyRecord<string, unknown>) => Record.ReadonlyRecord<string, unknown>
  >;
}) => {
  const fieldKeys = Record.keys(options.fields);

  // The wire document only decodes error documents carrying *this* error's
  // status and code, so unions of error schemas stay discriminated — e.g. an
  // endpoint declaring both `IssueNotFound` and `UserNotFound` (two 404s with
  // distinct codes) decodes each document into the right class.
  const strictDocument = ErrorDocument(
    Schema.Struct({
      ...ErrorObject.fields,
      status: Schema.Literals([String(options.status)]),
      code: Schema.Literals([options.code]),
    }),
  );

  // The default `meta`: the fields, so a client reconstructs the error. A
  // `detail` field the error object's own `detail` already carries is not
  // copied, and an empty `meta` (every field optional and absent) is left
  // out rather than sent as `{}`. `decode` reads either place.
  const defaultMeta = (fields: Encoded, detail: Option.Option<string>) =>
    definedMember(
      "meta",
      Array.match(
        fieldKeys.flatMap((key) =>
          fields[key] === undefined || (key === "detail" && Option.contains(detail, fields[key]))
            ? []
            : [[key, fields[key]] as const],
        ),
        { onEmpty: () => undefined, onNonEmpty: Record.fromEntries },
      ),
    );

  // The document itself is the shared one, so every error response in an
  // OpenAPI document refers to the one `ErrorDocument`.
  const document = WireDocument.pipe(Schema.decodeTo(strictDocument));

  const tagged = Schema.TaggedStruct(options.tag, options.fields);
  const encoded = tagged.pipe(
    Schema.encodeTo(
      document,
      SchemaTransformation.transform<typeof tagged.Encoded, typeof strictDocument.Type>({
        // document -> the struct's encoded form ({ _tag, ...fields }). A field
        // the document's `meta` does not carry is left absent (not
        // `undefined`), so an optional field decodes from a document another
        // server wrote without `meta`; a `detail` field falls back to the
        // error object's own `detail` — the source-bearing 400s of the
        // schema-error middleware carry it there and nowhere else.
        decode: (doc) => {
          const first = doc.errors[0];
          const meta = Option.match(options.fromMeta, {
            onNone: () => first?.meta ?? {},
            onSome: (fromMeta) => fromMeta(first?.meta ?? {}),
          });
          const fields: Types.Mutable<Record.ReadonlyRecord<string, unknown>> = {};
          Array.forEach(fieldKeys, (key) => {
            if (key in meta) fields[key] = meta[key];
            else if (key === "detail" && first?.detail !== undefined) fields[key] = first.detail;
          });
          return { _tag: options.tag, ...fields };
        },
        // the struct's encoded form -> document. An optional field the
        // instance leaves absent stays out of `meta` (an `undefined` member
        // is not JSON), mirroring `decode` above.
        encode: (input) => {
          const fields: Encoded = input;
          const detail = options.detail(fields);
          return {
            errors: [
              {
                ...someMember("id", options.id(fields)),
                ...someMember("links", options.links(fields)),
                status: String(options.status),
                code: options.code,
                ...someMember("title", options.title),
                ...someMember("detail", detail),
                ...someMember("source", options.source(fields)),
                ...Option.match(options.meta, {
                  onNone: () => defaultMeta(fields, detail),
                  onSome: (meta) => someMember("meta", meta(fields)),
                }),
              },
            ],
          };
        },
      }),
    ),
  );
  // The struct keeps its fields (the class constructor validates against
  // them) while its AST carries the document encoding.
  return tagged.rebuild(encoded.ast);
};

/**
 * Declares a JSON:API error in one shot: a tagged error class whose wire
 * encoding is a spec-compliant JSON:API error document.
 *
 * The class is an `HttpApi` error schema in its own right, as an
 * `HttpApiError.Problem` class is: pass it as the `error` of an
 * `HttpApiEndpoint` or an `HttpApiMiddleware.Service`, and it answers with
 * its document at its status. An instance that reaches the router undeclared
 * answers the same way.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { ApiError } from "@thomasfosterau/effect-jsonapi"
 *
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   code: "not_found",
 *   title: "Resource not found",
 *   fields: { id: Schema.String },
 *   detail: (e) => `Article ${e.id} not found`
 * }) {}
 *
 * // in a handler:   Effect.fail(new ArticleNotFound({ id: "42" }))
 * // in a client:    Effect.catchTag("ArticleNotFound", (e) => ...)
 *
 * // a field-scoped validation error: `source` is a function of the fields,
 * // since which query parameter it names depends on the instance
 * class BadFilter extends ApiError.make<BadFilter>()("BadFilter", {
 *   status: 400,
 *   fields: { field: Schema.String },
 *   detail: (e) => `Unknown filter field "${e.field}"`,
 *   source: (e) => ({ parameter: `filter[${e.field}]` })
 * }) {}
 *
 * console.log(ApiError.toDocument(new BadFilter({ field: "body" })).errors[0]?.source)
 * // → { parameter: "filter[body]" }
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const make =
  <Self = never>(identifier?: string) =>
  <const Tag extends string, const Fields extends Schema.Struct.Fields = NoMembers>(
    tag: Tag,
    config: Config<Fields>,
  ): ApiErrorClass<Self, Tag, Fields> =>
    makeClass<Self, Tag, Fields>(tag, config, identifier);

// The class `make` builds, erased over `Self`, `tag` and `fields`: its schema
// and metadata. The wire schema is derived lazily per final
// subclass, so it is a `Schema.Top` until `makeClass`'s overload names it.
interface ErasedClass extends Schema.Top {
  readonly status: number;
  readonly code: string;
  readonly title: Option.Option<string>;
  readonly wire: Schema.Top;
}

// The class `make` builds. The base class is built over erased `tag` /
// `fields`, since a class cannot extend a constructor type that is still
// generic in them, so the implementation is typed over the erased class and
// the overload restores `Self`, `Tag` and `Fields`.
function makeClass<Self, Tag extends string, Fields extends Schema.Struct.Fields>(
  tag: Tag,
  config: Config<Fields>,
  identifier?: string,
): ApiErrorClass<Self, Tag, Fields>;
function makeClass(
  tag: string,
  config: Config<Schema.Struct.Fields>,
  identifier?: string,
): ErasedClass {
  const fields = config.fields ?? {};
  const code = config.code ?? snakeCase(tag);
  // `detail` and `source`, constant or per occurrence, as functions of the
  // encoded fields: `None` when this occurrence carries none.
  const detailOf = config.detail;
  const detail = (encoded: Schema.Struct.Encoded<Schema.Struct.Fields>): Option.Option<string> =>
    maybe(Predicate.isFunction(detailOf) ? detailOf(encoded) : detailOf);
  const sourceOf = config.source;
  const source = (
    encoded: Schema.Struct.Encoded<Schema.Struct.Fields>,
  ): Option.Option<ErrorSource> =>
    maybe(Predicate.isFunction(sourceOf) ? sourceOf(encoded) : sourceOf);
  const title = Option.fromUndefinedOr(config.title);
  const idOf = config.id;
  const id = (encoded: Schema.Struct.Encoded<Schema.Struct.Fields>): Option.Option<string> =>
    idOf === undefined ? Option.none() : maybe(idOf(encoded));
  // Declared in wire form, so decoded here into the value the document holds.
  const decodeLinks = Schema.decodeUnknownSync(ErrorLinks);
  const linksOf = config.links;
  const links = (encoded: Schema.Struct.Encoded<Schema.Struct.Fields>): Option.Option<ErrorLinks> =>
    Option.map(maybe(Predicate.isFunction(linksOf) ? linksOf(encoded) : linksOf), decodeLinks);
  const meta = Option.map(
    Option.fromUndefinedOr(config.meta),
    (metaOf) => (encoded: Schema.Struct.Encoded<Schema.Struct.Fields>) => maybe(metaOf(encoded)),
  );
  const fromMeta = Option.fromUndefinedOr(config.fromMeta);

  const struct = wireStruct({
    tag,
    fields,
    status: config.status,
    code,
    title,
    detail,
    source,
    id,
    links,
    meta,
    fromMeta,
  });
  // The class is the endpoint error schema itself, as an
  // `HttpApiError.Problem` class is: annotated with its status and the JSON:API
  // media type, so `HttpApiEndpoint` takes it as an `error` directly.
  // The conditional `MissingSelfGeneric` branch only matters at the user's
  // `extends` clause, where `Self` is concrete: `ApiErrorSelf` stands in.
  const Base = Schema.Error<ApiErrorSelf>(identifier ?? tag)(struct, {
    httpApiStatus: config.status,
    "~httpApiEncoding": { _tag: "Json", contentType: MEDIA_TYPE },
  });

  class ApiErrorBase extends Base {
    static readonly status = config.status;
    static readonly code = code;
    static readonly title = title;
    // The brand `isApiError` and `Any` recognise, on the prototype so it is
    // never an own (encoded) field of the instance.
    get [TypeId](): TypeId {
      return TypeId;
    }
    // A client error is the caller's to fix, not the server's to report.
    override get [ErrorReporter.ignore](): boolean {
      return config.status < 500;
    }
    // An instance no endpoint declares still answers with its error document.
    [HttpServerRespondable.symbol]() {
      return Effect.sync(() =>
        HttpServerResponse.jsonUnsafe(toDocument(this), {
          status: config.status,
          contentType: MEDIA_TYPE,
        }),
      );
    }
    // The class itself: kept so code written against `wire` keeps working.
    static get wire() {
      return this;
    }
  }

  return ApiErrorBase;
}

/**
 * Encodes an {@link make} error instance to its JSON:API error-document value
 * (`{ errors: [...] }`), independent of Effect's HttpApi.
 *
 * Use this to render a JSON:API error body from a plain framework hook (e.g. a
 * SvelteKit hook) that negotiates content or validates requests outside an
 * `HttpApi` — the same encoding the endpoint middleware applies, reachable on
 * its own.
 *
 * It takes an {@link Any}, so a value a hook caught is narrowed with
 * {@link isApiError} first. (Before 0.20.0 it took any `object` and threw at
 * runtime on a non-`ApiError`; it still throws on a value that fakes the
 * brand without a `wire` schema.)
 *
 * @example
 * ```ts
 * import { ApiError } from "@thomasfosterau/effect-jsonapi"
 *
 * const body = ApiError.toDocument(new ApiError.BadRequest({ detail: "bad query" }))
 * // → { errors: [{ status: "400", code: "bad_request", title: "Bad Request", detail: "bad query" }] }
 *
 * const caught: unknown = new ApiError.Forbidden({})
 * if (ApiError.isApiError(caught)) console.log(ApiError.toDocument(caught).errors[0]?.status)
 * // → 403
 * ```
 *
 * @since 0.3.0
 * @category utils
 */
export const toDocument = (error: Any): typeof WireDocument.Type => {
  const wire = Predicate.hasProperty(error.constructor, "wire")
    ? error.constructor.wire
    : undefined;
  if (!Schema.isSchema(wire)) {
    throw declarationError(
      "ApiError.toDocument expects an instance of an ApiError.make(...) class (with a static `wire` schema)",
    );
  }
  const document = Schema.encodeUnknownSync(serviceFree(wire))(error);
  if (!Schema.is(WireDocument)(document)) {
    throw declarationError(
      `ApiError.toDocument: ${error._tag}'s wire schema did not encode to an error document`,
    );
  }
  return document;
};

// ---------------------------------------------------------------------------
// The status catalogue: one class per `HttpApiError` status, same names and
// statuses, rendered as JSON:API error documents. `Standard` below lists the
// ones every JSON:API endpoint declares.
// ---------------------------------------------------------------------------

/**
 * 400 Bad Request: malformed query parameters or document structure.
 *
 * @since 0.1.0
 * @category errors
 */
export class BadRequest extends make<BadRequest>()("BadRequest", {
  status: 400,
  code: "bad_request",
  title: "Bad Request",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => Option.fromUndefinedOr(entry.detail),
}) {}

/**
 * 401 Unauthorized: the request carries no valid credentials.
 *
 * @since 0.27.0
 * @category errors
 */
export class Unauthorized extends make<Unauthorized>()("Unauthorized", {
  status: 401,
  code: "unauthorized",
  title: "Unauthorized",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => Option.fromUndefinedOr(entry.detail),
}) {}

/**
 * 403 Forbidden: the client is not allowed to perform this operation.
 *
 * @since 0.1.0
 * @category errors
 */
export class Forbidden extends make<Forbidden>()("Forbidden", {
  status: 403,
  code: "forbidden",
  title: "Forbidden",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => Option.fromUndefinedOr(entry.detail),
}) {}

/**
 * 403 Forbidden: the request writes a field this viewer may not write — or may
 * not read. `ResourceService.authorize`'s `fields` policy answers it, with
 * `source.pointer` naming the member in the request document (`/data/attributes/salary`,
 * or `/data` for a relationship write; an atomic operation names
 * `/atomic:operations/N/data/…`).
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert"
 * import { ApiError } from "@thomasfosterau/effect-jsonapi"
 *
 * const [error] = ApiError.toDocument(
 *   new ApiError.ForbiddenField({ field: "salary", pointer: "/data/attributes/salary" })
 * ).errors
 * deepStrictEqual(error?.source, { pointer: "/data/attributes/salary" })
 * ```
 *
 * @since 0.36.0
 * @category errors
 */
export class ForbiddenField extends make<ForbiddenField>()("ForbiddenField", {
  status: 403,
  code: "forbidden_field",
  title: "Forbidden Field",
  fields: { field: Schema.String, pointer: Schema.String },
  detail: (entry) => `The field "${entry.field}" may not be written or read in this request`,
  source: (entry) => ({ pointer: entry.pointer }),
}) {}

/**
 * 404 Not Found: the requested resource does not exist, or the client may not
 * know it does.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert"
 * import { ApiError } from "@thomasfosterau/effect-jsonapi"
 *
 * const [error] = ApiError.toDocument(new ApiError.NotFound({ detail: "No article a1" })).errors
 * strictEqual(error?.status, "404")
 * strictEqual(error?.detail, "No article a1")
 * ```
 *
 * @since 0.27.0
 * @category errors
 */
export class NotFound extends make<NotFound>()("NotFound", {
  status: 404,
  code: "not_found",
  title: "Not Found",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => Option.fromUndefinedOr(entry.detail),
}) {}

/**
 * 405 Method Not Allowed: the resource does not support the request method.
 *
 * @since 0.27.0
 * @category errors
 */
export class MethodNotAllowed extends make<MethodNotAllowed>()("MethodNotAllowed", {
  status: 405,
  code: "method_not_allowed",
  title: "Method Not Allowed",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => Option.fromUndefinedOr(entry.detail),
}) {}

/**
 * 406 Not Acceptable: JSON:API §5 content negotiation — the `Accept` header
 * contains the JSON:API media type only with media type parameters.
 *
 * @since 0.1.0
 * @category errors
 */
export class NotAcceptable extends make<NotAcceptable>()("NotAcceptable", {
  status: 406,
  code: "not_acceptable",
  title: "Not Acceptable",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => Option.fromUndefinedOr(entry.detail),
}) {}

/**
 * 408 Request Timeout: the server gave up waiting for the request.
 *
 * @since 0.27.0
 * @category errors
 */
export class RequestTimeout extends make<RequestTimeout>()("RequestTimeout", {
  status: 408,
  code: "request_timeout",
  title: "Request Timeout",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => Option.fromUndefinedOr(entry.detail),
}) {}

/**
 * 409 Conflict: the request violates server constraints (e.g. duplicate id,
 * type mismatch between the URL and the document).
 *
 * @since 0.1.0
 * @category errors
 */
export class Conflict extends make<Conflict>()("Conflict", {
  status: 409,
  code: "conflict",
  title: "Conflict",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => Option.fromUndefinedOr(entry.detail),
}) {}

/**
 * 409 Conflict for a client-generated id that already exists (JSON:API 1.1
 * §Client-Generated IDs: a server MUST answer 409 to a create whose id is
 * taken). Its `source.pointer` names the id: `/data/id` by default, or the
 * `pointer` given (an atomic `add` names `/atomic:operations/N/data/id`).
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert"
 * import { ApiError } from "@thomasfosterau/effect-jsonapi"
 *
 * const [error] = ApiError.toDocument(new ApiError.DuplicateId({ id: "a1" })).errors
 * deepStrictEqual(error?.source, { pointer: "/data/id" })
 * ```
 *
 * @since 0.23.0
 * @category errors
 */
export class DuplicateId extends make<DuplicateId>()("DuplicateId", {
  status: 409,
  code: "duplicate_id",
  title: "Conflict",
  fields: { id: Schema.String, pointer: Schema.optionalKey(Schema.String) },
  detail: (entry) => `A resource with id "${entry.id}" already exists`,
  source: (entry) => ({ pointer: entry.pointer ?? "/data/id" }),
}) {}

/**
 * 410 Gone: the resource existed but has been removed for good.
 *
 * @since 0.27.0
 * @category errors
 */
export class Gone extends make<Gone>()("Gone", {
  status: 410,
  code: "gone",
  title: "Gone",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => Option.fromUndefinedOr(entry.detail),
}) {}

/**
 * 412 Precondition Failed: an `If-Match` validator does not match the
 * resource's current version.
 *
 * @since 0.33.0
 * @category errors
 */
export class PreconditionFailed extends make<PreconditionFailed>()("PreconditionFailed", {
  status: 412,
  code: "precondition_failed",
  title: "Precondition Failed",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => entry.detail ?? "The If-Match precondition failed",
  source: { header: "if-match" },
}) {}

/**
 * 415 Unsupported Media Type: JSON:API §5 content negotiation — the request
 * `Content-Type` is the JSON:API media type with media type parameters.
 *
 * @since 0.1.0
 * @category errors
 */
export class UnsupportedMediaType extends make<UnsupportedMediaType>()("UnsupportedMediaType", {
  status: 415,
  code: "unsupported_media_type",
  title: "Unsupported Media Type",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => Option.fromUndefinedOr(entry.detail),
}) {}

/**
 * 422 Unprocessable Entity: the request is well formed but its content cannot be processed.
 *
 * @since 0.27.0
 * @category errors
 */
export class UnprocessableEntity extends make<UnprocessableEntity>()("UnprocessableEntity", {
  status: 422,
  code: "unprocessable_entity",
  title: "Unprocessable Entity",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => Option.fromUndefinedOr(entry.detail),
}) {}

/**
 * 428 Precondition Required: an endpoint requires an `If-Match` header but
 * the request did not carry one.
 *
 * @since 0.33.0
 * @category errors
 */
export class PreconditionRequired extends make<PreconditionRequired>()("PreconditionRequired", {
  status: 428,
  code: "precondition_required",
  title: "Precondition Required",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => entry.detail ?? "This endpoint requires an If-Match header",
  source: { header: "if-match" },
}) {}

/**
 * 500 Internal Server Error: the server failed while handling the request.
 *
 * @since 0.27.0
 * @category errors
 */
export class InternalServerError extends make<InternalServerError>()("InternalServerError", {
  status: 500,
  code: "internal_server_error",
  title: "Internal Server Error",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => Option.fromUndefinedOr(entry.detail),
}) {}

/**
 * 501 Not Implemented: the server does not support this operation.
 *
 * @since 0.27.0
 * @category errors
 */
export class NotImplemented extends make<NotImplemented>()("NotImplemented", {
  status: 501,
  code: "not_implemented",
  title: "Not Implemented",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => Option.fromUndefinedOr(entry.detail),
}) {}

/**
 * 503 Service Unavailable: the server cannot handle the request right now; retry later.
 *
 * @since 0.27.0
 * @category errors
 */
export class ServiceUnavailable extends make<ServiceUnavailable>()("ServiceUnavailable", {
  status: 503,
  code: "service_unavailable",
  title: "Service Unavailable",
  fields: { detail: Schema.optionalKey(Schema.String) },
  detail: (entry) => Option.fromUndefinedOr(entry.detail),
}) {}

/**
 * The error responses every JSON:API endpoint declares automatically:
 * 400 (malformed request), 406 and 415 (content negotiation).
 *
 * @since 0.1.0
 * @category constants
 */
export const Standard = [BadRequest, NotAcceptable, UnsupportedMediaType] as const;

// ---------------------------------------------------------------------------
// Query-parameter errors — JSON:API §Query Parameters requires a 400 when a
// server doesn't support a requested `include` path, `sort` field or
// `fields[TYPE]` member; each carries what *is* supported in `meta`, so a
// rejection is the only round trip a client needs to learn the legal set —
// and `source.parameter` names the query parameter that was rejected
// (`include`, `sort` or `fields[TYPE]`), the same member the schema-error
// middleware sets on a decode-time 400.
// ---------------------------------------------------------------------------

/**
 * 400 Bad Request: a requested `?include=` path is not one of the paths this
 * endpoint supports.
 *
 * `meta.includablePaths` carries the endpoint's whole supported set, so a
 * client that guessed wrong learns the legal paths without a second request.
 *
 * @example
 * ```ts
 * import { ApiError } from "@thomasfosterau/effect-jsonapi"
 *
 * const error = new ApiError.UnsupportedIncludePath({
 *   path: "author.employer",
 *   includablePaths: ["author", "comments", "comments.author"]
 * })
 * ApiError.toDocument(error)
 * // → { errors: [{
 * //      status: "400",
 * //      code: "unsupported.include-path",
 * //      title: "Unsupported Include Path",
 * //      detail: "Include path \"author.employer\" is not supported...",
 * //      source: { parameter: "include" },
 * //      meta: { path: "author.employer", includablePaths: [...] }
 * //    }] }
 * ```
 *
 * @since 0.15.0
 * @category errors
 */
export class UnsupportedIncludePath extends make<UnsupportedIncludePath>()(
  "UnsupportedIncludePath",
  {
    status: 400,
    code: "unsupported.include-path",
    title: "Unsupported Include Path",
    fields: {
      path: Schema.String,
      includablePaths: Schema.Array(Schema.String),
    },
    detail: (entry) =>
      `Include path "${entry.path}" is not supported; supported paths: ${Array.match(
        entry.includablePaths,
        {
          onEmpty: () => "(none)",
          onNonEmpty: (paths) => paths.join(", "),
        },
      )}`,
    source: { parameter: "include" },
  },
) {}

/**
 * 400 Bad Request: a requested `?include=` path has more hops than this
 * endpoint allows.
 *
 * Distinct from {@link UnsupportedIncludePath}: depth is a different question
 * from membership, and a caller that asked for one hop too many needs to be
 * told about the cap, not told its path doesn't exist. A validator checking
 * both should check depth first — see {@link Query.validateIncludePaths}.
 *
 * `meta.includablePaths` carries the endpoint's whole supported set, as on
 * {@link UnsupportedIncludePath}, so a caller that over-nested a path learns
 * which paths it may retry with.
 *
 * @example
 * ```ts
 * import { ApiError } from "@thomasfosterau/effect-jsonapi"
 *
 * const error = new ApiError.UnsupportedIncludeDepth({
 *   path: "author.employer.address",
 *   maxDepth: 2,
 *   includablePaths: ["author", "author.employer"]
 * })
 * ApiError.toDocument(error)
 * // → { errors: [{
 * //      status: "400",
 * //      code: "unsupported.include-depth",
 * //      title: "Unsupported Include Depth",
 * //      detail: "Include path \"author.employer.address\" exceeds the maximum include depth of 2; supported paths: author, author.employer",
 * //      source: { parameter: "include" },
 * //      meta: { path: "author.employer.address", maxDepth: 2, includablePaths: ["author", "author.employer"] }
 * //    }] }
 * ```
 *
 * @since 0.15.0
 * @category errors
 */
export class UnsupportedIncludeDepth extends make<UnsupportedIncludeDepth>()(
  "UnsupportedIncludeDepth",
  {
    status: 400,
    code: "unsupported.include-depth",
    title: "Unsupported Include Depth",
    fields: {
      path: Schema.String,
      maxDepth: Schema.Int,
      includablePaths: Schema.Array(Schema.String),
    },
    detail: (entry) =>
      `Include path "${entry.path}" exceeds the maximum include depth of ${entry.maxDepth}; supported paths: ${Array.match(
        entry.includablePaths,
        { onEmpty: () => "(none)", onNonEmpty: (paths) => paths.join(", ") },
      )}`,
    source: { parameter: "include" },
  },
) {}

/**
 * 400 Bad Request: a requested `?sort=` field is not one of the fields this
 * endpoint allows sorting on.
 *
 * `meta.sortableFields` carries the whole sortable set, mirroring
 * {@link UnsupportedIncludePath}'s `meta.includablePaths`.
 *
 * @example
 * ```ts
 * import { ApiError } from "@thomasfosterau/effect-jsonapi"
 *
 * const error = new ApiError.UnsupportedSortField({
 *   field: "internalScore",
 *   sortableFields: ["title", "createdAt"]
 * })
 * ApiError.toDocument(error)
 * // → { errors: [{
 * //      status: "400",
 * //      code: "unsupported.sort-field",
 * //      title: "Unsupported Sort Field",
 * //      detail: "Sort field \"internalScore\" is not supported...",
 * //      source: { parameter: "sort" },
 * //      meta: { field: "internalScore", sortableFields: [...] }
 * //    }] }
 * ```
 *
 * @since 0.15.0
 * @category errors
 */
export class UnsupportedSortField extends make<UnsupportedSortField>()("UnsupportedSortField", {
  status: 400,
  code: "unsupported.sort-field",
  title: "Unsupported Sort Field",
  fields: {
    field: Schema.String,
    sortableFields: Schema.Array(Schema.String),
  },
  detail: (entry) =>
    `Sort field "${entry.field}" is not supported; supported fields: ${Array.match(
      entry.sortableFields,
      {
        onEmpty: () => "(none)",
        onNonEmpty: (fields) => fields.join(", "),
      },
    )}`,
  source: { parameter: "sort" },
}) {}

/**
 * 400 Bad Request: a requested `?fields[TYPE]=` member is not one of the
 * resource type's attributes.
 *
 * `meta.attributes` carries the resource type's whole attribute set, mirroring
 * {@link UnsupportedIncludePath}'s `meta.includablePaths`.
 *
 * @example
 * ```ts
 * import { ApiError } from "@thomasfosterau/effect-jsonapi"
 *
 * const error = new ApiError.UnsupportedFieldsetMember({
 *   type: "articles",
 *   field: "internalNotes",
 *   attributes: ["title", "body"]
 * })
 * ApiError.toDocument(error)
 * // → { errors: [{
 * //      status: "400",
 * //      code: "unsupported.fieldset",
 * //      title: "Unsupported Fieldset Member",
 * //      detail: "Field \"internalNotes\" is not a supported attribute of \"articles\"...",
 * //      source: { parameter: "fields[articles]" },
 * //      meta: { type: "articles", field: "internalNotes", attributes: [...] }
 * //    }] }
 * ```
 *
 * @since 0.15.0
 * @category errors
 */
export class UnsupportedFieldsetMember extends make<UnsupportedFieldsetMember>()(
  "UnsupportedFieldsetMember",
  {
    status: 400,
    code: "unsupported.fieldset",
    title: "Unsupported Fieldset Member",
    fields: {
      type: Schema.String,
      field: Schema.String,
      attributes: Schema.Array(Schema.String),
    },
    detail: (entry) =>
      `Field "${entry.field}" is not a supported attribute of "${entry.type}"; supported attributes: ${Array.match(
        entry.attributes,
        {
          onEmpty: () => "(none)",
          onNonEmpty: (attributes) => attributes.join(", "),
        },
      )}`,
    source: (entry) => ({ parameter: `fields[${entry.type}]` }),
  },
) {}

/**
 * 400 Bad Request: a query parameter names a field the viewer may not read, so
 * answering it would reveal the field's values — `filter[<field>]` matches on
 * them, `sort=<field>` orders by them. `ResourceService.authorize`'s `fields`
 * policy answers it, with `source.parameter` naming the parameter (`sort`, or
 * `filter[<field>]`).
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert"
 * import { ApiError } from "@thomasfosterau/effect-jsonapi"
 *
 * const [error] = ApiError.toDocument(
 *   new ApiError.HiddenFieldParameter({ field: "salary", parameter: "filter[salary]" })
 * ).errors
 * deepStrictEqual(error?.source, { parameter: "filter[salary]" })
 * ```
 *
 * @since 0.36.0
 * @category errors
 */
export class HiddenFieldParameter extends make<HiddenFieldParameter>()("HiddenFieldParameter", {
  status: 400,
  code: "hidden_field_parameter",
  title: "Hidden Field Parameter",
  fields: { field: Schema.String, parameter: Schema.String },
  detail: (entry) =>
    `The field "${entry.field}" is not readable, so "${entry.parameter}" may not name it`,
  source: (entry) => ({ parameter: entry.parameter }),
}) {}

/**
 * The standard query-parameter errors JSON:API §Query Parameters implies:
 * unsupported `include` paths and depth, and unsupported `sort` and
 * `fields[TYPE]` members. Unlike {@link Standard}, these aren't declared on
 * every endpoint automatically — spread them into an endpoint's `error`
 * option for the query features it actually enables.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { ApiError, Endpoint, Group, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String }
 * })
 *
 * const articles = Group.make(
 *   Article,
 *   Endpoint.list(Article, {
 *     sort: true,
 *     error: [...ApiError.QueryParameterErrors]
 *   })
 * )
 * ```
 *
 * @since 0.15.0
 * @category constants
 */
export const QueryParameterErrors = [
  UnsupportedIncludePath,
  UnsupportedIncludeDepth,
  UnsupportedSortField,
  UnsupportedFieldsetMember,
] as const;
