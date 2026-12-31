/**
 * JSON:API protocol middleware.
 *
 * Three `HttpApiMiddleware` services enforce the parts of the spec that live
 * outside schemas:
 *
 *   - {@link ContentNegotiation} — JSON:API §5 content negotiation:
 *       - a request `Content-Type: application/vnd.api+json` carrying media
 *         type parameters other than `ext` / `profile` (or unsupported
 *         extension URIs) → 415 Unsupported Media Type
 *       - an `Accept` header in which every instance of the JSON:API media
 *         type carries such parameters or is weighted `q=0` → 406 Not
 *         Acceptable (the `q` weight itself is not a media type parameter,
 *         per RFC 9110 §12.4.2, so it never counts against the whitelist; a
 *         malformed `q` counts as the default weight, so it never causes a
 *         406 on its own)
 *   - {@link SchemaErrors} — converts request validation failures (malformed
 *     query parameters, payloads, path parameters) into spec-compliant
 *     JSON:API 400 error documents instead of the default HttpApi error shape:
 *     an error object per reported issue, each with a `detail` and a `source`
 *     naming the offending `parameter` (`filter[age][gt]`, `page[limit]`),
 *     `pointer` (`/data/attributes/title`) or `header`. HttpApi decodes each
 *     request part with the default parse options (`errors: "first"`), so a
 *     part yields one error object — except the `filter` family, whose codec
 *     reports every offending key together. A create or update whose
 *     resource object names a `type` the endpoint does not serve is the
 *     exception, answered with 409 Conflict naming `/data/type`
 *     (§Creating Resources; §Updating Resources), as is a client-generated
 *     `data.id` on a `createPayload`, answered with 403 Forbidden naming
 *     `/data/id` (§Client-Generated IDs), and on an atomic `add`, naming
 *     `/atomic:operations/N/data/id`. An undeclared `attributes` /
 *     `relationships` member is a 400 at that member, except an @-member
 *     (`@context`), which is ignored (§Member Names: @-Members). It also rejects, with a 400
 *     naming it, a query parameter whose family base name is made only of
 *     a-z, names an extension's parameter (`ext:param`) or is not a legal
 *     member name (`foo!`, `page.limit`), and that neither the specification
 *     defines nor the endpoint declares nor the allow-list admits (JSON:API
 *     1.1 §Query Parameters; `_`, jQuery's cache-buster, is admitted by
 *     default), and a parameter of one of
 *     the specification's own families — `include`, `fields[TYPE]`, `sort`,
 *     `page[…]`, `filter[…]` — on an endpoint that does not declare it, or
 *     declares it with an empty vocabulary, or a `page` / `filter` member
 *     the endpoint does not declare beside members it does, or a bracketed
 *     `include[…]` / `sort[…]`, which the specification does not define
 *     (§Inclusion of Related Resources; §Sorting on a collection endpoint;
 *     the general §Implementation-Specific Query Parameters rule otherwise;
 *     see {@link checkQueryParameters}). On the way out it re-checks full
 *     linkage (§Compound Documents) on the document the endpoint encoded,
 *     answering a violation with a JSON:API 500 (see {@link SchemaErrors}).
 *   - {@link CreatedLocation} — JSON:API §Creating Resources: a 201 create
 *     answers with a `Location` header copied from the created resource's
 *     `self` link.
 *
 * The first two are attached automatically by every `Endpoint` constructor
 * and the third by `Endpoint.create`, so any `HttpApi` containing JSON:API
 * endpoints will fail to build (at the type level) until {@link layer} is
 * provided — compliance cannot be forgotten.
 *
 * The first two are also usable **outside** those constructors, for hosts that own the
 * URL themselves: {@link negotiate} runs the §5 rules over plain headers and
 * {@link schemaError} builds the request-validation 400 (and
 * {@link schemaErrorDocument} the source-bearing document from the decoding
 * failure itself), both rendered with `ApiError.toDocument`. And for an api
 * built from the constructors whose host has already negotiated,
 * {@link layerHostNegotiated} satisfies the endpoints' negotiation
 * requirement without running §5 twice. {@link checkQueryParameters} is the
 * query-parameter naming rule standalone.
 *
 * ## Tracing
 *
 * The live {@link layerContentNegotiation} and {@link SchemaErrors}
 * implementations wrap their per-request decisions in `Effect.withSpan`,
 * under the stable names collected in {@link Span}. This is the package's
 * whole tracing surface: everything else it exports is either a plain schema
 * or a synchronous helper with no Effect to attach a span to.
 *
 * Spans need no layer or configuration to appear — `Effect.withSpan` reads
 * whatever `Tracer` is already in context and is a no-op when none is
 * provided, so a host with no tracing set up pays no cost and sees no
 * behavior change. Attributes are deliberately low-cardinality (an outcome,
 * a rule name, a request part) and never carry a header value, a filter
 * literal, a URL, or anything else that varies per request or could identify
 * a user — see each span's documentation under {@link Span}.
 *
 * @since 0.1.0
 */
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import { Digest } from "effect/crypto";
import * as Effect from "effect/Effect";
import * as ErrorReporter from "effect/ErrorReporter";
import { memoize } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaIssue from "effect/SchemaIssue";
import { Headers, HttpEffect, HttpRouter, HttpServerRespondable } from "effect/http";
import { toString as formatEtag, type Etag } from "effect/http/Etag";
import { HttpServerRequest, ParsedSearchParams } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { HttpApiError, HttpApiMiddleware } from "effect/http-api";
import {
  BadRequest,
  Conflict,
  Forbidden,
  NotAcceptable,
  PreconditionFailed,
  PreconditionRequired,
  toDocument,
  UnsupportedMediaType,
  type WireDocument,
} from "./ApiError.js";
import { pointer } from "./Document.js";
import type { ErrorSource } from "./Document.js";
import { declaredNames, declaresName } from "./internal/declaredQuery.js";
import { indexErrorMeta } from "./internal/errorMeta.js";
import {
  baseMediaType,
  MEDIA_TYPE,
  parametersAreAcceptable,
  parseMediaType,
  varyAccept,
} from "./internal/media.js";
import { CLIENT_ID_UNSUPPORTED, refusedClientIdPointer } from "./internal/refusedClientId.js";
import { HEADER } from "./internal/methodOverride.js";
import {
  conflictingId,
  conflictingType,
  isTypePath,
  PathIdentified,
  ServedTypes,
} from "./internal/servedTypes.js";
import { requestedFieldsets } from "./internal/linkage.js";
import {
  encodedDocument,
  unlinkedLabels,
  withCreatedLocation,
  withDocument,
} from "./internal/responseBody.js";
import { projectDocument } from "./internal/wireFieldsets.js";
import type { ExcludedField, Fieldsets } from "./internal/wireFieldsets.js";
import { wireLeaves } from "./internal/wireNames.js";
import {
  admitsNoValue,
  countParameter,
  definesMembers,
  type Family,
  fieldsetType,
  fieldsetValues,
  isFamily,
  isFamilyMember,
} from "./internal/vocabulary.js";
import { isMemberName } from "./internal/memberName.js";
import type { Negotiated, Unnegotiated } from "./internal/appliedExtensions.js";
import {
  applyExtensions,
  declaredExtensions,
  negotiatedExtensions,
  unnegotiatedMembers,
  unnegotiatedParameters,
} from "./internal/appliedExtensions.js";
import { EndpointExtensions } from "./internal/extensions.js";
import { isJsonObject } from "./internal/linkage.js";
import { errorResponse, SERVER_ERROR } from "./ServerErrors.js";
import { someMember } from "./internal/members.js";
import {
  type AcceptWithoutJsonApi,
  type ConditionalRequests,
  defaults,
  JsonApiConfig,
  type Options,
  resolve as resolvePolicy,
  type SparseFieldsets,
  type UnknownFieldsetMembers,
  type UnknownQueryParameters,
} from "./JsonApiConfig.js";
import { render } from "./internal/json.js";
import { bodyText } from "./internal/responseBody.js";
import {
  Annotation as ConditionalAnnotation,
  ifMatch as parseIfMatch,
  ifNoneMatch,
  matches as matchesIfMatch,
  type Declaration as ConditionalDeclaration,
} from "./internal/conditional.js";
import * as Version from "./internal/version.js";
import { directTargets, type Any as AnyResource } from "./Resource.js";
import { declaredKeys, orderPairs, serialise } from "./internal/canonical.js";

// ---------------------------------------------------------------------------
// Tracing
// ---------------------------------------------------------------------------

/**
 * The stable `Effect.withSpan` names this package's middleware emits,
 * namespaced under `effect-jsonapi.` so they cannot collide with a host
 * application's own spans. Centralised here (rather than inlined at each
 * `withSpan` call) so a consumer can match on them — in an exporter's
 * dashboard, a sampling rule, or a test — without depending on string
 * literals scattered through the source.
 *
 * Both spans are attached automatically by {@link layerContentNegotiation} and
 * {@link SchemaErrors}; there is nothing to enable, and they cost nothing
 * when no `Tracer` is in context.
 *
 * - `Span.negotiate` — one span per request, wrapping the JSON:API §5
 *   decision. Attributes: `jsonapi.negotiation.outcome` (`"accepted"` or
 *   `"rejected"`), and, only when rejected, `jsonapi.negotiation.rule`
 *   (`"content_type"` or `"accept"`, naming which header failed).
 * - `Span.schemaError` — one span per request-validation failure, wrapping
 *   the translation of that failure into a JSON:API 400 document. Attribute:
 *   `jsonapi.request_part` — the request part that failed (`"Params"`,
 *   `"Headers"`, `"Query"` or `"Payload"`; a query parameter rejected by
 *   name is tagged `"Query"`). A failure to encode the
 *   *response* is a server error, not a request-validation failure, and
 *   emits no such span.
 *
 * Every attribute value is one of a small fixed set of strings; none of them
 * is derived from a header value, a filter literal, a query string, or
 * anything else that could vary per request or identify a user.
 *
 * @example
 * ```ts
 * import { Middleware } from "@thomasfosterau/effect-jsonapi"
 *
 * Middleware.Span.negotiate // "effect-jsonapi.negotiate"
 * Middleware.Span.schemaError // "effect-jsonapi.schema_error"
 * ```
 *
 * @since 0.15.0
 * @category constants
 */
export const Span = {
  negotiate: "effect-jsonapi.negotiate",
  schemaError: "effect-jsonapi.schema_error",
} as const;

// ---------------------------------------------------------------------------
// Content negotiation predicates (JSON:API §5)
// ---------------------------------------------------------------------------

/**
 * Options for the content-negotiation predicates and middleware.
 *
 * @since 0.1.0
 * @category models
 */
export interface NegotiationOptions extends VaryOptions {
  /**
   * The JSON:API extension URIs this api supports (e.g.
   * `Atomic.EXTENSION_URI`). Media types carrying `ext` parameters whose URIs
   * are not all supported are rejected (415 / 406), per the spec.
   *
   * An `Extension.make` extension needs no entry: each endpoint whose schemas
   * carry its members supports it.
   *
   * Defaults to none.
   */
  readonly extensions?: ReadonlyArray<string>;
}

/**
 * The server's content-negotiation options: the {@link NegotiationOptions}
 * plus what to answer an `Accept` header that names no JSON:API media type.
 *
 * @since 0.23.0
 * @category models
 */
export interface ContentNegotiationOptions extends NegotiationOptions {
  /**
   * What an `Accept` naming no instance of the JSON:API media type and no
   * wildcard (`application/json`, `text/html`) is answered with:
   * `"notAcceptable"`, the default, is a 406; `"serve"` answers with the
   * JSON:API document anyway. An `Accept` that names the JSON:API media
   * type is judged by §5 either way. Falls back to
   * `JsonApiConfig.acceptWithoutJsonApi` in the middleware layers.
   */
  readonly acceptWithoutJsonApi?: AcceptWithoutJsonApi;
}

/**
 * The `Vary` option {@link NegotiationOptions} and {@link SchemaErrorsOptions}
 * share: each middleware adds `Accept` to the responses it answers or passes
 * on, so pass the same value to both ({@link layerWith} does).
 *
 * @since 0.23.0
 * @category models
 */
export interface VaryOptions {
  /**
   * Whether every response the middleware handles, success and error alike,
   * carries `Accept` in its `Vary` header, merged with any `Vary` already set
   * (JSON:API 1.1 §6.3: a server supporting `ext` or `profile` SHOULD, which
   * every api built on this package does). `false` leaves `Vary` to the api.
   * Falls back to `JsonApiConfig.varyAccept`.
   *
   * Defaults to `true`.
   *
   * @since 0.23.0
   */
  readonly varyAccept?: boolean;
}

/**
 * JSON:API §5: the server MUST respond with 415 if the request `Content-Type`
 * is the JSON:API media type with any media type parameters other than `ext`
 * or `profile`, or with an `ext` parameter carrying unsupported extension
 * URIs. A `q` parameter (and anything after it) is an accept-extension
 * parameter, not a media type parameter, so it never counts against this rule
 * — `Content-Type` has no meaningful use for it, but the split is positional
 * regardless of which header carries it.
 *
 * Other content types are left to the downstream payload decoder.
 *
 * @since 0.1.0
 * @category utils
 */
export const contentTypeIsAcceptable = (header?: string, options?: NegotiationOptions): boolean => {
  if (header === undefined) return true;
  const { base, parameters } = parseMediaType(header.trim());
  if (base !== MEDIA_TYPE) return true;
  return parametersAreAcceptable(parameters, options?.extensions ?? []);
};

/**
 * JSON:API §5: the server MUST respond with 406 if every instance of the
 * JSON:API media type in `Accept` carries media type parameters other than
 * `ext` / `profile` (or unsupported `ext` URIs). A wildcard (`*\/*`,
 * `application/*`) is no instance of the JSON:API media type, so it never
 * lifts the rule: it satisfies an `Accept` that names no JSON:API instance at
 * all, unless weighted `q=0`.
 *
 * A `q` parameter is a weight on the `Accept` entry (RFC 9110 §12.4.2), not a
 * media type parameter, so it never counts against the ext/profile rule. An
 * entry weighted `q=0` is an explicit refusal of that representation and is
 * skipped rather than treated as acceptable; any non-zero weight is treated
 * the same as an entry with no weight at all. A `q` outside the RFC 9110
 * `qvalue` grammar (`0` to `1`, at most three decimals — e.g. `q=`, `q=2`,
 * `q=abc`) is malformed and counts as the default weight `1`: the client
 * named the type, so a malformed weight is never a refusal and never causes
 * a 406 on its own. `Negotiation` reads a malformed `q` the same way.
 *
 * @since 0.1.0
 * @category utils
 */
export const acceptIsAcceptable = (
  header?: string,
  options?: ContentNegotiationOptions,
): boolean => {
  if (header === undefined) return true;
  const entries = Array.map(
    Array.filter(
      header.split(",").map((entry) => entry.trim()),
      (entry) => entry !== "",
    ),
    parseMediaType,
  );
  // A malformed `q` is the default weight, not a refusal (as in `Negotiation`).
  const accepted = (weight: Option.Option<number>) => Option.getOrElse(weight, () => 1) > 0;
  const jsonapi = Array.filter(entries, ({ base }) => base === MEDIA_TYPE);
  // A wildcard is no instance of the JSON:API media type, so it answers only
  // a header that names none: one that does is judged by its instances.
  if (Array.isReadonlyArrayEmpty(jsonapi)) {
    return (
      options?.acceptWithoutJsonApi === "serve" ||
      Array.some(
        entries,
        ({ base, weight }) => (base === "*/*" || base === "application/*") && accepted(weight),
      )
    );
  }
  return Array.some(
    jsonapi,
    ({ parameters, weight }) =>
      accepted(weight) && parametersAreAcceptable(parameters, options?.extensions ?? []),
  );
};

/**
 * Runs JSON:API §5 content negotiation over request headers, independent of
 * Effect's HttpApi — for use in a plain framework hook that owns the URL
 * (e.g. a SvelteKit hook) rather than an `HttpApi`.
 *
 * Takes the request's headers as any `Headers.Input` — a web `Headers`
 * (`request.headers`), an effect `Headers`, or a plain record — and reads its
 * `Content-Type` and `Accept`. Returns the {@link ApiError} the spec requires
 * when negotiation fails — a 415 {@link UnsupportedMediaType} for an
 * unacceptable `Content-Type`, or a 406 {@link NotAcceptable} for an
 * unacceptable `Accept` — or `None` when the request is acceptable. Render
 * the returned error to a JSON:API error document with
 * `ApiError.toDocument(error)`.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert"
 * import { Option } from "effect"
 * import { ApiError, Middleware } from "@thomasfosterau/effect-jsonapi"
 *
 * // inside a framework hook, from the request headers:
 * const request = new Request("https://example.com/articles", {
 *   method: "POST",
 *   headers: { "content-type": "application/vnd.api+json; charset=utf-8" }
 * })
 * const status = Option.map(Middleware.negotiate(request.headers), (error) =>
 *   // render the spec error body for the hook's response
 *   ApiError.toDocument(error).errors[0]?.status
 * )
 * strictEqual(Option.getOrUndefined(status), "415")
 * ```
 *
 * @since 0.3.0
 * @category utils
 */
export const negotiate = (
  headers: Headers.Input,
  options?: ContentNegotiationOptions,
): Option.Option<UnsupportedMediaType | NotAcceptable> => {
  const read = Headers.fromInput(headers);
  if (!contentTypeIsAcceptable(Option.getOrUndefined(Headers.get(read, "content-type")), options))
    return Option.some(new UnsupportedMediaType());
  if (!acceptIsAcceptable(Option.getOrUndefined(Headers.get(read, "accept")), options))
    return Option.some(new NotAcceptable());
  return Option.none();
};

/**
 * The part of a request whose decoding failed — the input to
 * {@link schemaError} and {@link schemaErrorDocument}.
 *
 * These are the request-side kinds `HttpApiSchemaError` uses; HttpApi calls
 * the request body `"Payload"`. Its `"Body"` kind is not a request part: it is
 * a failure to encode the handler's *response* — a server error that
 * {@link SchemaErrors} never answers as a 400 — so a host that decodes a
 * request body itself names it `"Payload"` too.
 *
 * @since 0.7.0
 * @category models
 */
export type RequestPart = "Params" | "Headers" | "Query" | "Payload";

/**
 * The JSON:API 400 a request-validation failure produces — the standalone form
 * of what {@link SchemaErrors} applies inside `HttpApi`.
 *
 * Pair it with {@link negotiate} to run the package's §5 negotiation and its
 * request-validation error shape from a plain framework hook that owns the URL,
 * without adopting the `Endpoint` constructors: decode with your own schemas,
 * and render this error with `ApiError.toDocument` when decoding fails. The
 * resulting document is byte-identical to the one an `Endpoint`-built api
 * returns, so both halves of a shared URL space answer alike.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { ApiError, Middleware } from "@thomasfosterau/effect-jsonapi"
 *
 * const Query = Schema.Struct({ limit: Schema.FiniteFromString })
 *
 * // inside a framework hook, decoding the request yourself:
 * const decode = (params: Record<string, string>) => {
 *   const result = Schema.decodeUnknownExit(Query)(params)
 *   if (result._tag === "Failure") {
 *     const body = ApiError.toDocument(Middleware.schemaError("Query"))
 *     return { status: 400, body }
 *   }
 *   return { status: 200, body: result.value }
 * }
 *
 * decode({ limit: "nope" }).status // 400
 * ```
 *
 * @since 0.7.0
 * @category utils
 */
export const schemaError = (part: RequestPart): BadRequest =>
  new BadRequest({ detail: `Request ${part.toLowerCase()} failed validation` });

// A JSON Pointer (RFC 6901) from an issue path, reusing `Document.pointer`'s
// escaping so this spelling can't drift from the public constructors'.
const jsonPointer = (path: ReadonlyArray<string | number>): string =>
  "/" + path.map((segment) => pointer.escape(String(segment))).join("/");

// The `source` of one error object, from the part that failed and the issue's
// path: query keys are re-bracketed (`["page", "limit"]` → `page[limit]`; a
// grammar key like `filter[age][gt]` is already one segment) up to the first
// list index — everything after an index is inside a decoded value (the sort
// codec's `["sort", 0, "field"]`), not part of the wire key; path params and
// headers take the first segment; a request body (`Payload`) takes the JSON
// Pointer.
const sourceOf = (
  part: RequestPart,
  path: ReadonlyArray<string | number>,
): Option.Option<ErrorSource> =>
  Match.value(part).pipe(
    Match.when("Query", () => {
      const keys = Array.takeWhile(path, Predicate.isString);
      if (Array.isReadonlyArrayEmpty(keys)) return Option.none();
      return Option.some({
        parameter:
          keys[0] +
          keys
            .slice(1)
            .map((key) => `[${key}]`)
            .join(""),
      });
    }),
    Match.when("Params", () =>
      Option.map(Array.findFirst(path, Predicate.isString), (key): ErrorSource => ({
        parameter: key,
      })),
    ),
    Match.when("Headers", () =>
      Option.map(Array.findFirst(path, Predicate.isString), (key): ErrorSource => ({
        header: key,
      })),
    ),
    Match.when("Payload", () =>
      Array.isReadonlyArrayEmpty(path)
        ? Option.none()
        : Option.some<ErrorSource>({ pointer: jsonPointer(path) }),
    ),
    Match.exhaustive,
  );

/**
 * The JSON:API 400 document for a request-validation failure, from the
 * failure itself: one error object per issue the failure reports, each with
 * `status` `"400"`, `code` `"bad_request"`, `title` `"Bad Request"`, the
 * issue's message as `detail`, and a `source` naming what failed —
 * `source.parameter` for a query (`page[limit]`, `filter[age][gt]`) or path
 * parameter, `source.header` for a header, `source.pointer` (a JSON Pointer,
 * `/data/attributes/title`) for a body. When no source can be derived (the
 * whole part is malformed) it is the single-error document of
 * {@link schemaError}.
 *
 * A query parameter is named as the request sent it. A property the query
 * schema renames on the wire (`Schema.encodeKeys`, `Query.bracketKeys`,
 * `Query.bracketPageKeys`, `Query.flatList`) is rejected under its decoded
 * name once decoded, and `source.parameter` carries its wire name instead:
 * `include` for a property `paths` sent as `include`, `page[limit]` for a
 * bracketed `limit`. The same holds for a body member, at any depth, a
 * header and a path parameter: with `Schema.encodeKeys({ count: "itemCount" })`
 * a rejected `count` is `source.pointer` `/itemCount`, and with
 * `Schema.encodeKeys({ trace: "x-trace" })` a rejected header is
 * `source.header` `x-trace`. A key the schema does not rename keeps its own
 * name. To read a renamed struct's wire names, its transformation's decode
 * runs on probe values once per schema, as it does for a query, so a decode
 * with side effects has them run then.
 *
 * Where the schema that rejected the value publishes what it *would* have
 * accepted, the error object carries it as `meta`: a rejected `?include=` path
 * carries `meta.includablePaths` (the endpoint's whole supported set, as
 * {@link ApiError.UnsupportedIncludePath} does) and an unknown `?sort=` field
 * carries `meta.sortableFields`. A caller that guessed wrong learns the legal
 * vocabulary from the rejection instead of from a second request.
 *
 * How many issues a failure reports is the decoder's choice: HttpApi decodes
 * with the default parse options (`errors: "first"`), so inside
 * {@link SchemaErrors} a part yields one error object, except the `filter`
 * family, whose codec reports every offending key together. Decode with
 * `errors: "all"` yourself to get every failing value.
 *
 * This is what {@link SchemaErrors} answers with; reach for it directly
 * from a plain framework hook that decodes requests itself.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Middleware } from "@thomasfosterau/effect-jsonapi"
 *
 * const Query = Schema.Struct({ limit: Schema.FiniteFromString })
 *
 * const result = Schema.decodeUnknownResult(Query)({ limit: "nope" })
 * if (result._tag === "Failure") {
 *   Middleware.schemaErrorDocument("Query", result.failure)
 *   // → { errors: [{ status: "400", code: "bad_request", title: "Bad Request",
 *   //                detail: "Expected a finite number", source: { parameter: "limit" } }] }
 * }
 * ```
 *
 * @since 0.13.0
 * @category utils
 */
export const schemaErrorDocument = (
  part: RequestPart,
  error: Schema.SchemaError | SchemaIssue.Issue,
): typeof WireDocument.Type => {
  const issue = SchemaIssue.isIssue(error) ? error : error.issue;
  // Each leaf's path in decoded names, and as the request spelled it: a
  // query parameter, body member, header or path parameter
  // renamed on the wire is named by its wire name.
  const leaves = wireLeaves(issue);
  // Error `meta` a schema publishes for its own rejections — the include
  // whitelist, the sortable fields — indexed once per failure and looked up
  // per leaf by the path the leaf sits at.
  const metaAt = indexErrorMeta(issue);
  const errors = leaves.map((leaf) => {
    const path = leaf.wire.flatMap((key) =>
      Predicate.isString(key) || Predicate.isNumber(key) ? [key] : [],
    );
    return { detail: leaf.message, source: sourceOf(part, path), meta: metaAt(leaf.path) };
  });
  if (!errors.some((error) => Option.isSome(error.source))) return toDocument(schemaError(part));
  return {
    errors: errors.map(({ detail, source, meta }) => ({
      status: String(BadRequest.status),
      code: BadRequest.code,
      ...someMember("title", BadRequest.title),
      detail,
      ...someMember("source", source),
      ...someMember("meta", meta),
    })),
  };
};

// ---------------------------------------------------------------------------
// Reserved query parameter names (JSON:API 1.1 §Query Parameters)
// ---------------------------------------------------------------------------

// The general rule every family the specification defines falls back on,
// §Implementation-Specific Query Parameters: "If a server encounters a query
// parameter that does not follow the naming conventions above, or the server
// does not know how to process it as a query parameter from this
// specification, it MUST return `400 Bad Request`."
const GENERAL_RULE =
  "JSON:API requires a server to reject a query parameter from the specification " +
  "that it does not know how to process.";

// The detail of the 400 for a parameter of a family JSON:API 1.1 defines
// (`FAMILIES`, the single list of them) on an endpoint that does not support
// it: `include` under §Inclusion of Related Resources; `sort` under §Sorting
// on an endpoint that responds with a resource collection, and under the
// general rule on any other; `fields[TYPE]`, `page[…]` and `filter[…]` under
// the general rule, `fields` also because ignoring it would break
// §Sparse Fieldsets' MUST NOT on additional fields. An endpoint supports a
// family by declaring it with at least one legal value, and a
// `fields[TYPE]` by declaring that very name.
const UNSUPPORTED: Readonly<Record<Family, (parameter: string) => string>> = {
  include: () =>
    'This endpoint does not support the "include" parameter. JSON:API requires an ' +
    "endpoint that does not support inclusion of related resources to reject any " +
    "request that carries it.",
  fields: (parameter) =>
    `This endpoint does not support the "${parameter}" parameter: it supports no sparse ` +
    `fieldset of that name. ${GENERAL_RULE}`,
  sort: () =>
    'This endpoint does not support the "sort" parameter. JSON:API requires a server ' +
    "that does not support the requested sorting to reject it.",
  page: () =>
    `This endpoint does not support the "page" parameter family: it does not paginate. ${GENERAL_RULE}`,
  filter: () =>
    `This endpoint does not support the "filter" parameter family: it does not filter. ${GENERAL_RULE}`,
};

// The detail of the 400 for a parameter of a family on an endpoint that
// declares other names of the family but not this one: a misspelt
// `filter[stauts]` beside a declared `filter[status]`, a `page[sise]` beside
// `page[size]`, a bare `include` beside a hand-built `include[x]`, which the
// query schema would otherwise drop. It names the ones the endpoint does
// declare, a family prefix (an open record of it) as `filter[…]`.
const undeclaredMember = (
  parameter: string,
  family: Family,
  members: ReadonlyArray<string>,
): string =>
  `This endpoint does not support the "${parameter}" parameter: of the "${family}" family ` +
  `it supports only ${members.map((member) => `"${member.endsWith("[") ? `${member}…]` : member}"`).join(", ")}. ` +
  GENERAL_RULE;

// The detail of the 400 for a bracketed `include[…]` or `sort[…]` on an
// endpoint that supports the bare parameter: JSON:API defines only
// the bare one, so the query schema would otherwise drop it and the handler
// would never see it.
const bracketedBareOnly = (parameter: string, family: Family): string =>
  `This endpoint does not support the "${parameter}" parameter: JSON:API defines only ` +
  `the bare "${family}" parameter, which this endpoint supports. ${GENERAL_RULE}`;

// The detail of the 400 for a parameter of a family the specification
// defines, on an endpoint that declares other names of that family: a
// bracketed `include[…]` / `sort[…]` beside the bare parameter, or an
// undeclared member of the names the endpoint does declare. With none
// declared, the family's own detail; `fields[TYPE]` always keeps its own,
// which already names the parameter.
const unsupportedDetail = (
  parameter: string,
  family: Family,
  declared: ReadonlyArray<string>,
): string => {
  const members = Array.dedupe(Array.filter(declared, (entry) => baseName(entry) === family));
  if (family === "fields" || !Array.isReadonlyArrayNonEmpty(members)) {
    return UNSUPPORTED[family](parameter);
  }
  return !definesMembers(family) && parameter !== family && members.includes(family)
    ? bracketedBareOnly(parameter, family)
    : undeclaredMember(parameter, family, members);
};

// A family base name made only of a-z is reserved for the specification.
const RESERVED_BASE_NAME = /^[a-z]+$/;

// JSON:API 1.1 §Extension-Specific Query Parameters: an extension's
// parameter base name is its namespace (alphanumeric, §Extensions), a colon,
// and a remainder made only of a-z.
const EXTENSION_BASE_NAME = /^([A-Za-z0-9]+):[a-z]+$/;

// A percent-encoded octet: an allow-list entry carrying one names a
// parameter only as it appears before decoding, which the check never sees.
const PERCENT_ENCODED = /%[0-9A-Fa-f]{2}/;

// How JSON:API 1.1 §Query Parameters classes a family base name: one of the
// specification's own families; another name made only of a-z, reserved for
// it; an extension's parameter; an implementation-specific name, a legal
// member name with a character outside a-z, which is the only kind a server
// may process without knowing it; or none of these, a name that "does not
// follow the naming conventions" (`foo!`, `page.limit`, `_`, an empty base
// name), which the server must answer 400 as it must the reserved ones.
type BaseNameKind = "family" | "reserved" | "extension" | "implementation" | "illegal";

const kindOf = (base: string): BaseNameKind =>
  isFamily(base)
    ? "family"
    : RESERVED_BASE_NAME.test(base)
      ? "reserved"
      : EXTENSION_BASE_NAME.test(base)
        ? "extension"
        : isMemberName(base)
          ? "implementation"
          : "illegal";

// A parameter's family base name: everything before its first `[` — `page`
// for `page[limit]`, `foo` for `foo[bar]`, the whole name when unbracketed.
const baseName = (name: string): string => {
  const bracket = name.indexOf("[");
  return bracket === -1 ? name : name.slice(0, bracket);
};

/**
 * Options for the reserved-query-parameter check {@link SchemaErrors} runs on
 * every request (see {@link checkQueryParameters}).
 *
 * @since 0.17.0
 * @category models
 */
export interface QueryParameterOptions {
  /**
   * Family base names the api accepts on every endpoint although no endpoint
   * declares them and JSON:API 1.1 §Query Parameters would have them answered
   * 400: a name made only of a-z, which the specification reserves — for a
   * host whose URL space carries its own lowercase parameters (`lang`, `ref`,
   * …) through to the api; an extension's parameter (`ext:param`), for an
   * extension whose query parameters the host processes itself; or a name
   * that is not a legal member name (`_`, `utm.source`). Each name admits
   * the bare parameter and its bracketed members (`lang` admits `lang` and
   * `lang[x]`); the endpoint never sees them in its decoded query, which
   * keeps only what its `query` schema declares — also when that schema
   * declares nothing.
   *
   * Accepting one is a deliberate deviation: prefer renaming the parameter
   * (`langCode`, `x-lang`) when the host controls it. Defaults to `["_"]`,
   * for jQuery's cache-buster (`$.ajax({ cache: false })` appends
   * `?_=<timestamp>`); a list replaces the default, so list `"_"` too to
   * keep admitting it, and pass `[]` to admit nothing.
   *
   * An entry that is not such a base name — a bracketed member (`lang[x]`),
   * a legal member name with a character outside a-z (`Lang`, `x-trace`), a
   * percent-encoded spelling (`page%5Bsize%5D`), or `""` — is refused with
   * {@link InvalidAllowedQueryParameter} rather than admitting nothing:
   * {@link layerSchemaErrors} and {@link layerWith} throw it when the layer is
   * built, {@link checkQueryParameters} when it is called. List a bracketed
   * member by its base name (`lang`), a name as it decodes, and drop an empty
   * entry; a legal member name with a character outside a-z is
   * implementation-specific and never rejected, so it needs no entry. So is
   * a family the specification defines (`include`,
   * `fields`, `sort`, `page`, `filter`), and any bracketed name of one: an
   * endpoint supports a family, or a `fields`, `page` or `filter` member
   * (`page[size]`), by declaring it in its `query` schema, and answers 400
   * under the specification's general rule when it does not (JSON:API 1.1
   * §Implementation-Specific Query Parameters: a server that "does not know
   * how to process it as a query parameter from this specification … MUST
   * return `400 Bad Request`"). JSON:API defines only the bare `include` and
   * `sort`, so a bracketed `include[]` or `sort[title]` is that 400 even
   * where the endpoint declares the bare parameter, and the refusal
   * says so; a name that only starts like a family's (`page[`, `filter[_]`)
   * is no member of it, and the refusal says that instead. The allow-list
   * cannot switch that 400 off, so a spec family is never silently ignored.
   */
  readonly allowedQueryParameters?: ReadonlyArray<string>;
  /**
   * What to do with a parameter whose family base name is not one of the
   * specification's families and that the endpoint does not declare or the
   * allow-list admit: a reserved name (`?lang=en`), an extension's
   * (`?ext:param=1`), or one that is not a legal member name.
   *
   * - `"reject"` (the default) answers it with a 400 naming it, as JSON:API
   *   1.1 requires of a server that does not know how to process it.
   * - `"ignore"` passes it over, for an api migrating to JSON:API whose
   *   clients already send such names. The specification's own families
   *   (`include`, `fields`, `sort`, `page`, `filter`) are still refused when
   *   undeclared, so a filter or page the endpoint cannot honour is never
   *   silently dropped.
   *
   * Falls back to `JsonApiConfig.unknownQueryParameters`.
   *
   * @since 0.23.0
   */
  readonly unknownQueryParameters?: UnknownQueryParameters;
}

/**
 * Options for {@link layerSchemaErrors}: the query-parameter options
 * plus the switch for the full-linkage check it runs on every encoded success.
 *
 * @since 0.17.0
 * @category models
 */
export interface SchemaErrorsOptions extends QueryParameterOptions, VaryOptions {
  /**
   * `false` skips the full-linkage check on the **encoded** response, which is
   * on by default. The document builders (`Handlers.data`,
   * `Handlers.collection`, and the `Assemble` builders over them) check full
   * linkage on the document value they return, but they do not know the
   * endpoint's schema, and encoding through it drops every relationship the
   * resource does not declare: an `included` member reached only through one
   * passes the builders, then arrives on the wire unreachable from the
   * primary data. So the middleware re-runs the same reachability walk — the
   * one the conformance kit's `spec/document/full-linkage` rule makes — over
   * every 2xx document the endpoint encoded with an `included` member, and
   * answers a violation as it answers a response its schema rejects: a
   * defect, reported at `Error` severity, that the client receives as the
   * opaque JSON:API 500 of `ServerErrors.SERVER_ERROR`. A request's sparse
   * fieldsets exempt what they exclude, as the spec does (see
   * {@link SchemaErrors}).
   *
   * A builder's own `checkLinkage: false` cannot reach this check — the
   * encoded document carries no trace of the value it came from — so a
   * handler that deliberately emits unlinked members turns it off here, for
   * every endpoint the layer serves. Only the encoded document decides, so
   * the check also covers a document built without the builders.
   */
  readonly checkLinkage?: boolean;
  /**
   * What the middleware does with a request's sparse fieldsets
   * (`?fields[TYPE]=…`) on the **encoded** 2xx document. JSON:API 1.1
   * §Sparse Fieldsets: an endpoint MUST NOT include fields the request
   * excludes in resource objects of that type.
   *
   * - `"project"` (the default) removes them, in the primary data and in
   *   `included` alike, so a handler that returns whole resources still
   *   answers to spec. A `relationships` member left empty is omitted.
   * - `"verify"` leaves the document alone and answers one that carries an
   *   excluded field as it answers a full-linkage violation: a defect, which
   *   the client receives as the opaque JSON:API 500.
   * - `"handler"` leaves sparse fieldsets to the handler
   *   (`Handlers.project(query.fields)`), unchecked.
   *
   * A document that already honours the fieldsets passes through every
   * mode unchanged, so a handler that projects itself costs one parse.
   * Falls back to `JsonApiConfig.sparseFieldsets`.
   *
   * @since 0.23.0
   */
  readonly sparseFieldsets?: SparseFieldsets;
  /**
   * What the middleware does with a sparse fieldset the endpoint cannot
   * honour as written.
   *
   * - `"reject"` (the default): an unknown field name in `fields[TYPE]`, or a
   *   `fields[TYPE]` for a type the endpoint never returns, is a 400 naming
   *   it.
   * - `"ignore"`: the unknown names are dropped before the query is decoded
   *   (a fieldset left with none selects no fields), and so is a
   *   `fields[TYPE]` for a type the endpoint never returns. An endpoint that
   *   declares no sparse fieldsets at all still answers every `fields[TYPE]`
   *   with the 400: it would answer with fields the request excludes.
   *
   * Falls back to `JsonApiConfig.unknownFieldsetMembers`.
   *
   * @since 0.25.0
   */
  readonly unknownFieldsetMembers?: UnknownFieldsetMembers;
  /**
   * Conditional-request handling, falling back to
   * `JsonApiConfig.conditionalRequests`. Defaults to disabled.
   *
   * @since 0.33.0
   */
  readonly conditionalRequests?: ConditionalRequests;
}

/**
 * An `allowedQueryParameters` entry that is not a family base name the check
 * would otherwise reject (one made only of the letters a-z, an extension's
 * parameter, or one that is not a legal member name), or that names a
 * family the specification defines
 * (`include`, `fields`, `sort`, `page`, `filter`) or a bracketed name of one
 * (`page[size]`, `include[]`, `page[`; see
 * {@link QueryParameterOptions.allowedQueryParameters}). Thrown when
 * {@link layerSchemaErrors} or {@link layerWith} builds its layer, and by
 * {@link checkQueryParameters}, so a misspelt entry fails at startup instead
 * of leaving the parameter it meant to admit rejected, and a spec family
 * never ends up silently ignored.
 *
 * @example
 * ```ts
 * import { Middleware } from "@thomasfosterau/effect-jsonapi"
 *
 * try {
 *   Middleware.layerSchemaErrors({ allowedQueryParameters: ["lang[region]"] })
 * } catch (error) {
 *   console.log((error as Middleware.InvalidAllowedQueryParameter).parameter)
 * }
 * // → lang[region]
 * ```
 *
 * @since 0.17.0
 * @category errors
 */
export class InvalidAllowedQueryParameter extends Schema.TaggedError<
  InvalidAllowedQueryParameter,
  { readonly brand: unique symbol }
>()("InvalidAllowedQueryParameter", { parameter: Schema.String, message: Schema.String }) {}

// The tail of the refusal of an allow-list entry the 400 for a family the
// specification defines covers.
const CANNOT_SWITCH_OFF =
  "answers 400 under the specification's general rule when it does not, which the " +
  "allow-list cannot switch off; remove the entry.";

// Why an allow-list entry of a family the specification defines is refused:
// the family itself, a bracketed member of it such as `page[size]` (whose
// base name would be refused in turn), a bracketed `include[…]` / `sort[…]`,
// which the specification does not define at all, or a name that
// only starts like one (`page[`, `filter[_]`), which is not a member.
const familyRefusal = (parameter: string, family: Family): string => {
  const entry = `allowedQueryParameters entry "${parameter}"`;
  if (parameter === family) {
    return (
      `${entry} names a query parameter family JSON:API defines. An endpoint supports ` +
      `it by declaring it in its query schema, and ${CANNOT_SWITCH_OFF}`
    );
  }
  if (!isFamilyMember(parameter, family)) {
    return (
      `${entry} starts with the "${family}" query parameter family name JSON:API defines ` +
      `but is not a well-formed member of it: a member is "${family}" followed by "[]" or ` +
      "square-bracketed member names. The allow-list cannot admit a name of that family; " +
      "remove the entry."
    );
  }
  if (!definesMembers(family)) {
    return (
      `${entry} is a bracketed member of the "${family}" query parameter family, but ` +
      `JSON:API defines only the bare "${family}" parameter. An endpoint answers a ` +
      "bracketed one 400 under the specification's general rule unless its query schema " +
      "declares that very name, which the allow-list cannot switch off; remove the entry."
    );
  }
  return (
    `${entry} is a member of the "${family}" query parameter family JSON:API defines. ` +
    `An endpoint supports it by declaring it in its query schema, and ${CANNOT_SWITCH_OFF}`
  );
};

// The refusal of an allow-list entry the check never rejects.
const needsNoEntry = (entry: string): string =>
  `${entry} is a legal member name with a character outside a-z: an ` +
  "implementation-specific name, which the check never rejects, so it needs no entry.";

// Why an allow-list entry is refused, if it is: one that is not a family
// base name the check rejects could never match a parameter it rejects, and
// one of a family the specification defines would switch off the 400 the
// general rule calls for.
const refusal = (parameter: string): Option.Option<string> => {
  const base = baseName(parameter);
  if (isFamily(base)) return Option.some(familyRefusal(parameter, base));
  const entry = `allowedQueryParameters entry "${parameter}"`;
  if (parameter === "") {
    return Option.some(`${entry} is empty. An empty entry names no parameter; remove it.`);
  }
  if (PERCENT_ENCODED.test(parameter)) {
    return Option.some(
      `${entry} looks percent-encoded, but the allow-list is matched against decoded ` +
        "parameter names; list the name as it decodes.",
    );
  }
  if (base === "") {
    return Option.some(
      `${entry} has an empty family base name, which no entry can admit; remove it.`,
    );
  }
  const kind = kindOf(base);
  if (kind === "implementation") return Option.some(needsNoEntry(entry));
  if (base !== parameter) {
    return Option.some(
      `${entry} is not a family base name. List its base name "${base}", which admits ` +
        "the bare parameter and every bracketed member of its family.",
    );
  }
  return Option.none();
};

// The allow-list, every entry checked to be a family base name the check
// rejects and the specification does not define.
const allowedBaseNames = (options?: QueryParameterOptions): ReadonlyArray<string> => {
  const allowed = options?.allowedQueryParameters ?? defaults.allowedQueryParameters;
  const refused = Array.findFirst(allowed, (parameter) =>
    Option.map(
      refusal(parameter),
      (message) => new InvalidAllowedQueryParameter({ parameter, message }),
    ),
  );
  if (Option.isSome(refused)) throw refused.value;
  return allowed;
};

// Whether a parameter is one the endpoint supports, given the names it
// declares and the allow-list. Every name of a family the specification
// defines is its own parameter — a `fields[TYPE]` per resource type,
// a `page[KEY]` or `filter[KEY]` per declared key, and the bare
// `include` / `sort`, which admit no bracketed member — so only that
// very name, or a declared prefix of its family (`fields[`, `filter[`: an
// open record of it), admits it (`declaresName`). A declared name of any
// other base name the check rejects — reserved, an extension's, or not a
// legal member name — admits its whole family, as does an allowed base name.
// An implementation-specific name is always supported.
const isSupported = (
  name: string,
  declared: ReadonlyArray<string>,
  allowed: ReadonlyArray<string>,
  unknown: UnknownQueryParameters,
): boolean => {
  const base = baseName(name);
  const kind = kindOf(base);
  if (kind === "implementation" || allowed.includes(base)) return true;
  if (kind === "family") return declaresName(declared, name);
  if (unknown === "ignore") return true;
  return declared.some((entry) => baseName(entry) === base);
};

// The detail of the 400 for a parameter whose base name is not one of the
// specification's families.
const unprocessedDetail = (parameter: string, base: string): string => {
  const unsupported = `Query parameter "${parameter}" is not supported.`;
  const extension = EXTENSION_BASE_NAME.exec(base);
  if (extension !== null) {
    return (
      `${unsupported} Its family base name "${base}" names a parameter of the JSON:API ` +
      `extension with namespace "${extension[1]}", which this server does not process.`
    );
  }
  if (RESERVED_BASE_NAME.test(base)) {
    return (
      `${unsupported} JSON:API reserves parameter names made only of the letters a-z for ` +
      "the specification; an implementation-specific parameter's name must contain at " +
      "least one other character, such as a capital letter."
    );
  }
  return (
    `${unsupported} ${base === "" ? "Its family base name is empty, which is" : `Its family base name "${base}" is`} ` +
    "not a legal JSON:API member name, as an implementation-specific parameter's must be: " +
    "one that starts and ends with a letter, a digit or a non-ASCII character, and " +
    'carries "-", "_" or a space only in between.'
  );
};

// The check behind `checkQueryParameters`, over an allow-list
// `allowedBaseNames` has already validated: `layerSchemaErrors` validates
// once, when it is built, rather than on every request.
const rejectQueryParameters = (
  names: Iterable<string>,
  declared: ReadonlyArray<string>,
  allowed: ReadonlyArray<string>,
  unknown: UnknownQueryParameters,
): Option.Option<typeof WireDocument.Type> => {
  const rejected = Array.dedupe(
    Array.filter(
      Array.fromIterable(names),
      (name) => !isSupported(name, declared, allowed, unknown),
    ),
  );
  if (!Array.isReadonlyArrayNonEmpty(rejected)) return Option.none();
  return Option.some({
    errors: rejected.map((parameter) => ({
      status: String(BadRequest.status),
      code: BadRequest.code,
      ...someMember("title", BadRequest.title),
      detail: Option.getOrElse(
        Option.map(Option.liftPredicate(baseName(parameter), isFamily), (family) =>
          unsupportedDetail(parameter, family, declared),
        ),
        () => unprocessedDetail(parameter, baseName(parameter)),
      ),
      source: { parameter },
    })),
  });
};

/**
 * The input to {@link checkQueryParameters}: the
 * {@link QueryParameterOptions} plus the parameters the endpoint declares.
 *
 * @since 0.17.0
 * @category models
 */
export interface QueryParameterCheck extends QueryParameterOptions {
  /**
   * The query parameter names the endpoint's own query schema declares
   * (`q`, `page[limit]`, `fields[articles]`, …). Each admits its whole
   * family, except a name of a family the specification defines, which
   * admits only itself: a sparse fieldset is per resource type, so
   * `fields[articles]` does not admit `fields[people]`; a page or filter
   * key is per key, so `page[limit]` does not admit `page[size]`; and
   * JSON:API defines only the bare `include` and `sort`, so a declared
   * `include` does not admit `include[]`. A name ending in `[`
   * (`fields[`, `filter[`) admits every name it opens.
   * An endpoint that supports one of the specification's families
   * (`include`, `fields[TYPE]`, `sort`, `page`, `filter`) lists it here:
   * undeclared, it is rejected. One that declares it with an empty
   * vocabulary (no include path, no sortable field, no filterable field, a
   * resource type with no attribute) supports no value of it, so leaves it
   * out, as {@link SchemaErrors} does. Defaults to none.
   */
  readonly declared?: ReadonlyArray<string>;
}

/**
 * JSON:API 1.1 §Query Parameters: a query parameter whose family base name is
 * made only of the letters a-z is reserved for the specification, so a server
 * that does not know how to process one MUST answer 400 Bad Request, as it
 * must one whose name "does not follow the naming conventions" — a base name
 * that is not a legal member name (`foo!`, `page.limit`, `_`) — or that names
 * an extension's parameter (`ext:param`) it does not process. That
 * covers a parameter of one of the specification's own families on an
 * endpoint that does not support it, and two sections require the same 400
 * outright: §Inclusion of Related Resources for `include`, and §Sorting for
 * `sort` on an endpoint that responds with a resource collection. For
 * `fields[TYPE]`, ignoring it would also break §Sparse Fieldsets, under which
 * an endpoint "MUST NOT include additional [fields]" beyond the requested set.
 * Returns that 400 document — one error object per offending parameter, each
 * naming it in `source.parameter` — or `None` when every parameter is
 * acceptable.
 *
 * A parameter is acceptable when its family base name (everything before the
 * first `[`):
 *
 * - is a legal member name (§Member Names) containing a character outside
 *   a-z (`fooBar`, `x-trace`, `foo_bar`, `x1`) — an implementation-specific
 *   parameter, ignored here;
 * - is the base of a name in `declared` — the only way a family the
 *   specification defines (`include`, `sort`, `page`, `filter`) is
 *   acceptable, since an endpoint that does not declare one does not
 *   support it (nor one that declares it with an empty vocabulary, which
 *   {@link SchemaErrors} leaves out of `declared`). A `fields[TYPE]` is
 *   acceptable only when `declared` lists that very name (or a `fields[`
 *   prefix): a sparse fieldset is per resource type, so a declared
 *   `fields[articles]` does not admit `fields[people]`, a bare `fields` or
 *   `fields[articles][x]`. A `page[…]` or `filter[…]`, and a bare `page` or
 *   `filter`, likewise: a declared `page[limit]` does not admit
 *   `page[size]`, and a declared `filter[status]` does not admit
 *   `filter[stauts]` or `filter[status][eq]`, each of which is answered
 *   naming the members `declared` does list; a `filter[` prefix (the open
 *   `filter: true` grammar) admits every `filter[…]`. A declared `include`
 *   or `sort` admits only the bare parameter: JSON:API defines no
 *   bracketed member of either, so `include[]` or `sort[title]` is answered
 *   saying so, unless `declared` lists that very name; or
 * - is listed in `allowedQueryParameters`, which defaults to `["_"]` (jQuery's
 *   cache-buster).
 *
 * Throws {@link InvalidAllowedQueryParameter} for an `allowedQueryParameters`
 * entry that is not a family base name the check would reject, or that names
 * one of the specification's families or a bracketed name of one.
 *
 * {@link SchemaErrors} runs this on every request before the endpoint
 * decodes anything, with the names the endpoint's query schema declares.
 * Call it directly from a plain framework hook that decodes requests itself.
 *
 * @example
 * ```ts
 * import { Option } from "effect"
 * import { Middleware } from "@thomasfosterau/effect-jsonapi"
 *
 * // the names of the request's query parameters, e.g. from `URLSearchParams`
 * const names = new URLSearchParams("q=hello&unknown=1&fooBar=2&foo!=3&_=4").keys()
 *
 * const document = Middleware.checkQueryParameters(names, { declared: ["q"] })
 * Option.map(document, (document) => document.errors.map((error) => error.source))
 * // Some([{ parameter: "unknown" }, { parameter: "foo!" }])
 * ```
 *
 * @since 0.17.0
 * @category utils
 */
export const checkQueryParameters = (
  names: Iterable<string>,
  options?: QueryParameterCheck,
): Option.Option<typeof WireDocument.Type> =>
  rejectQueryParameters(
    names,
    options?.declared ?? [],
    allowedBaseNames(options),
    options?.unknownQueryParameters ?? defaults.unknownQueryParameters,
  );

// What an endpoint supports, for `checkQueryParameters`: the wire names its
// query schema declares (`declaredNames`; none when it could accept a name
// the walk cannot enumerate, and the check then stands aside), less every
// name of a family it declares with no legal value — `include: { paths: []
// }`, `sort: true` over no attributes, `filter: true` over no filterable
// field, a `fields[TYPE]` whose type has no attribute. Such a parameter
// supports no value, so it counts as undeclared: every request that carries it gets the same 400 as on an endpoint
// that never declared it. Each name is read off the property its wire
// parameter decodes into, and no other (`admitsNoValue`); a `fields[TYPE]`
// off that type's fieldset alone, so a neighbouring type keeps its own.
const supportedNames = (ast: SchemaAST.AST): Option.Option<ReadonlyArray<string>> =>
  Option.map(declaredNames(ast), (names) =>
    Array.filter(names, (name) => !admitsNoValue(ast, name)),
  );

// Endpoints are built once and served many times; walk each query schema once.
const declaredFor = memoize((endpoint: HttpApiEndpoint.Top): Option.Option<ReadonlyArray<string>> =>
  endpoint.query === undefined ? Option.some([]) : supportedNames(endpoint.query.ast),
);

// ---------------------------------------------------------------------------
// Middleware services
// ---------------------------------------------------------------------------

/**
 * Enforces JSON:API §5 content negotiation. Fails with
 * {@link UnsupportedMediaType} (415) or {@link NotAcceptable} (406), both of
 * which encode to JSON:API error documents.
 *
 * @since 0.1.0
 * @category services
 */
export class ContentNegotiation extends HttpApiMiddleware.Service<ContentNegotiation>()(
  "effect-jsonapi/ContentNegotiation",
  { error: [NotAcceptable.wire, UnsupportedMediaType.wire] as const },
) {}

/**
 * Converts request validation failures (`HttpApiSchemaError`: malformed
 * params, query, payload or headers) into JSON:API 400 error documents, and
 * rejects reserved all-lowercase query parameters the endpoint does not
 * process, the specification's own families included, and parameters whose
 * names are not legal member names or name an extension's parameter (see
 * {@link checkQueryParameters}). A failure to encode the
 * handler's response is left a server error, and so is an encoded document
 * that breaks full linkage.
 *
 * In detail: every request validation failure is answered with the JSON:API 400 error document of
 * {@link schemaErrorDocument} — an error object per reported issue (one per
 * request part under HttpApi's `errors: "first"`, every offending key for the
 * `filter` family), each with a `detail` and a `source` naming the offending
 * parameter, header or body member.
 *
 * Two payload failures are not a 400. On `Endpoint.create` and
 * `Endpoint.update`, a resource object whose `data.type` is a string naming a
 * type the endpoint does not serve (`{ "data": { "type": "people", … } }` to
 * `POST /articles`) is answered with JSON:API's 409 Conflict, an
 * `ApiError.Conflict`-shaped error object whose `source.pointer` is
 * `/data/type` (§Creating Resources → 409 Conflict; §Updating Resources →
 * 409 Conflict). A `type` that is missing or not a string stays the 400, as
 * does every other malformed member. It applies only where the payload's
 * failure is at `/data/type`, so a flat command-input payload
 * (`resource.createInput`) and a relationship endpoint's linkage keep their
 * 400. The 409 is not declared among the endpoint's errors, so a derived
 * client fails with the raw `HttpClientError` carrying the response, or an
 * `ErrorResponse` under `Client.make`'s `decodeErrors`.
 *
 * And a client-generated `data.id` that `Resource.createPayload` rejects
 * (`{ "data": { "type": "articles", "id": "client-1", … } }` to
 * `POST /articles`) is answered with 403 Forbidden, an
 * `ApiError.Forbidden`-shaped error object whose `source.pointer` is
 * `/data/id` (§Client-Generated IDs: a server MUST answer 403 to an
 * unsupported request to create a resource with a client-generated id), on
 * any endpoint whose payload is `createPayload`. The handler never runs. A
 * `type` or member that fails beside the id is reported instead, with the 409
 * or 400 it earns; a payload of the endpoint's own that declares `data.id`
 * supports client ids, and is not touched. An atomic `add` operation
 * carrying an `id` is answered the same way, with the 403 naming
 * `/atomic:operations/N/data/id`, so no operation is performed; the
 * decode stops at the first operation that fails, which decides the answer.
 *
 * It also answers a query parameter whose family base name is made only of
 * a-z, and which the endpoint neither declares nor the specification defines
 * (`?unknown=1`, `?foo[bar]=1`), with a 400 naming it in `source.parameter`:
 * JSON:API 1.1 reserves those names for the specification, so a server that
 * does not know how to process one MUST reject it. So is a parameter whose
 * base name is not a legal member name (`?foo!=1`, `?page.limit=1`) or names
 * an extension's parameter (`?ext:param=1`), which do not follow the
 * specification's naming conventions — except `?_=`, jQuery's cache-buster,
 * which the default allow-list admits. Implementation-specific names,
 * legal member names carrying a character outside a-z (`?fooBar=1`,
 * `?x-trace=1`), are ignored as before. {@link layerSchemaErrors} accepts
 * extra names a host needs.
 *
 * Likewise an `include` or `sort` parameter on an endpoint whose `query`
 * schema does not declare it — `?include=author` on `Endpoint.get(R)`
 * without `include`, `?sort=title` on `Endpoint.get(R)`, which never
 * declares `sort` — is a 400 naming it, whatever its value (an empty
 * `?include=` too). So is one the schema declares with an empty vocabulary,
 * which supports no value: `include: { paths: [] }`, `include: true` on a
 * resource with no relationships, `sort: true` on one with no attributes.
 * This 400 falls under JSON:API 1.1's general rule (§Implementation-Specific
 * Query Parameters: a server that "does not know how to process it as a
 * query parameter from this specification … MUST return `400 Bad
 * Request`"), which covers every case here, `sort` on a single-resource
 * endpoint (`GET /articles/1?sort=title`) included. Two sections repeat it
 * for their own family: §Inclusion of Related Resources for `include`, and
 * §Sorting for `sort` on an endpoint that responds with a resource
 * collection. Only the property the schema decodes the `include` /
 * `sort` parameter into decides whether its vocabulary is empty, read
 * through a union or `Schema.suspend`: one whose codec publishes no
 * vocabulary (`Query.IncludeList`, a custom codec), or a non-empty one in
 * any member of a union, supports the family. That is the property the
 * schema's encoding sends under the parameter's name, whatever its decoded
 * name: with `Schema.encodeKeys({ paths: "include", order: "sort" })`, the
 * `include` parameter is decided by `paths` and `sort` by `order`, and a
 * decoded `include` sent as `inc` decides nothing about `include`; a
 * transformation between two structs that renames nothing pairs each name
 * with itself, whatever order either struct lists them in. Where the
 * encoding cannot show which property that is (a chain of more than one
 * transformation, one that fails on a probe value, a `Middleware`), the
 * property of that name decides, or failing one, every property whose name
 * the wire does not declare.
 *
 * The same holds for `fields[TYPE]`, `page[…]` and `filter[…]`: on an
 * endpoint whose `query` schema does not declare the family —
 * `?page[limit]=10` or `?filter[status]=open` on `Endpoint.get(R)`,
 * `?fields[articles]=title` on an endpoint declared without `fields` — the
 * parameter is a 400 naming it, whatever its value, under the general
 * §Implementation-Specific Query Parameters rule; so is one declared with an
 * empty vocabulary (`filter: true` on a resource with no filterable field,
 * `page: {}`, `filter: {}`). `fields` is per resource type: a `fields[TYPE]`
 * the endpoint declares no sparse fieldset for, or whose type has no
 * attribute to select, is a 400 naming that parameter, and a bare `fields`
 * or a `fields[TYPE][…]` likewise, while the endpoint's other
 * `fields[TYPE]` keep decoding. Ignoring such a fieldset would answer with
 * the very fields the client excluded, which §Sparse Fieldsets forbids ("an
 * endpoint MUST NOT include additional [fields] in resource objects of that
 * type in its response").
 *
 * `page` and `filter` are per member too: on an endpoint that declares
 * an explicit `filter: { key: Schema }` map or a set of page keys
 * (`Query.Page.Offset`'s `page[offset]` / `page[limit]`, `Query.Page.Number`,
 * `Query.Page.Cursor`, a `Query.bracketPageKeys` struct), a member it does
 * not declare — `?filter[stauts]=open` beside a declared `filter[status]`,
 * `?page[sise]=10` beside `page[size]`, a deeper `filter[status][eq]`, or a
 * bare `filter` / `page` — is a 400 naming that parameter as the request
 * spelt it and listing the members the endpoint does declare, under the
 * spec's general rule. The query schema would otherwise drop it, and the
 * client would get an unfiltered or unpaginated collection. A member counts
 * by the name its encoding sends it under, so `Schema.encodeKeys({ state:
 * "filter[status]" })` declares `filter[status]`, not `filter[state]`. The
 * open `filter: true` grammar declares the bare `filter` and every
 * `filter[…]`, so its own codec still rejects a malformed member as before;
 * so does a hand-built open record of a family
 * (`Schema.Record(Schema.TemplateLiteral(["filter[", Schema.String, "]"]), …)`),
 * which admits every member it opens.
 *
 * JSON:API defines only the bare `include` and `sort`, so a bracketed
 * one — `?include[]=author`, `?include[x]=author`, `?sort[title]=1`,
 * `?sort[x][y]=1` — is a 400 naming it under the spec's general rule, on an
 * endpoint that declares the bare parameter as on one that does not; the
 * query schema would otherwise drop it. A hand-built query schema that
 * declares such a name itself (a `"sort[x]"` property) supports that very
 * name, and only it.
 *
 * A handler whose response fails to encode against its endpoint's own schema
 * (`HttpApiSchemaError` kind `"Body"` or `"ResponseHeaders"`) is a server
 * bug, not a bad request: it stays a defect, which the request's error
 * reporting sees at `Error` severity and the client receives as the opaque
 * JSON:API 500 of `ServerErrors.SERVER_ERROR`.
 *
 * So is a 2xx document that, **as encoded**, breaks full linkage: an
 * `included` member its primary data cannot reach through resource linkage
 * (§Compound Documents). The document builders check the value they build,
 * but encoding drops any relationship the endpoint's schema does not declare,
 * so a member linked only through one passes them and is caught here.
 * The walk is the conformance kit's `spec/document/full-linkage` rule's, over
 * the bytes the client receives; {@link layerSchemaErrors} turns it off
 * ({@link SchemaErrorsOptions.checkLinkage}).
 *
 * The spec's one exemption is read from the request: full linkage is waived
 * "when relationship fields that would otherwise contain linkage data are
 * excluded due to sparse fieldsets" (§Compound Documents). The encoded
 * document cannot show what an excluded relationship linked, nor which
 * relationships a type has, so once the walk reaches a resource object of a
 * type the request's `fields[TYPE]` names, no member is reported:
 * `?include=author&fields[articles]=title` answers its included author, while
 * `?include=author` answering the same document is still the 500. The
 * builders' check is the exact one (`Handlers.buildIncluded`).
 *
 * The decode and encode failures are caught through Effect's own seam,
 * `HttpApiMiddleware.layerSchemaErrorTransform`, the one
 * `HttpApiMiddleware.layerProblemDetails` builds on for RFC 9457.
 *
 * On an endpoint that carries an `Extension.make` extension's members, it
 * also answers 400 to a request that uses one without naming the extension in
 * `ext`, and sends them only to a request whose `Accept` asks for it.
 *
 * @since 0.1.0
 * @category services
 */
export class SchemaErrors extends HttpApiMiddleware.Service<SchemaErrors>()(
  "effect-jsonapi/SchemaErrors",
  {
    error: BadRequest.wire,
  },
) {}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

const withVaryAccept: HttpEffect.PreResponseHandler = (_, response) =>
  Effect.succeed(
    HttpServerResponse.setHeader(response, "vary", varyAccept(response.headers["vary"])),
  );

// Both middlewares register it, since either may answer first; the merge is
// idempotent, so running it twice adds `Accept` once.
const registerVaryAccept = (varyAccept: boolean) =>
  varyAccept ? HttpEffect.appendPreResponseHandler(withVaryAccept) : Effect.void;

/**
 * Creates the live {@link ContentNegotiation} implementation, optionally
 * supporting JSON:API extensions (e.g. atomic operations) or serving an
 * `Accept` that names no JSON:API media type
 * ({@link ContentNegotiationOptions}). A member left out is read from
 * `JsonApiConfig` when the layer is built.
 *
 * @since 0.27.0
 * @category constructors
 */
export const layerContentNegotiation = (
  options?: ContentNegotiationOptions,
): Layer.Layer<ContentNegotiation> =>
  Layer.effect(
    ContentNegotiation,
    Effect.map(Effect.service(JsonApiConfig), (config): typeof ContentNegotiation.Service => {
      const resolved: ContentNegotiationOptions = {
        extensions: options?.extensions ?? config.extensions,
        acceptWithoutJsonApi: options?.acceptWithoutJsonApi ?? config.acceptWithoutJsonApi,
        varyAccept: options?.varyAccept ?? config.varyAccept,
      };
      return Effect.fnUntraced(function* (httpEffect, { endpoint, group }) {
        const request = yield* HttpServerRequest;
        const served = resolvePolicy(resolved, group, endpoint);
        // Registered before anything can fail, so a 406 / 415, a handler's
        // error and a success all carry it.
        yield* registerVaryAccept(served.varyAccept !== false);
        // The served extensions, and those the endpoint declares as its own or
        // carries the members of.
        const own = [
          ...annotatedExtensions(endpoint),
          ...declaredExtensions(endpoint).map(({ uri }) => uri),
        ];
        const negotiated = Array.isReadonlyArrayEmpty(own)
          ? served
          : { ...served, extensions: Array.dedupe([...(served.extensions ?? []), ...own]) };
        const error = yield* Effect.sync(() => negotiate(request.headers, negotiated)).pipe(
          Effect.tap((error) =>
            Effect.annotateCurrentSpan(
              Option.match(error, {
                onNone: () => ({ "jsonapi.negotiation.outcome": "accepted" }),
                onSome: (error) => ({
                  "jsonapi.negotiation.outcome": "rejected",
                  "jsonapi.negotiation.rule":
                    error instanceof UnsupportedMediaType ? "content_type" : "accept",
                }),
              }),
            ),
          ),
          Effect.withSpan(Span.negotiate),
        );
        if (Option.isSome(error)) return yield* error.value;
        return yield* httpEffect;
      });
    }),
  );

const annotatedExtensions = (endpoint: HttpApiEndpoint.Top): ReadonlyArray<string> =>
  Option.getOrElse(Context.getOption(endpoint.annotations, EndpointExtensions), () => []);

// The `HttpApiSchemaError` kinds HttpApi raises while encoding the handler's
// *response* rather than decoding the request: `Body` for the success value,
// `ResponseHeaders` for its declared headers. Either means the handler produced
// something its own endpoint's schema rejects — a server bug, not a bad request.
type ResponsePart = Extract<HttpApiError.HttpApiSchemaError["kind"], "Body" | "ResponseHeaders">;

const isResponsePart = (kind: HttpApiError.HttpApiSchemaError["kind"]): kind is ResponsePart =>
  kind === "Body" || kind === "ResponseHeaders";

// The defect a response-encoding failure dies with — and a wire full-linkage
// violation, the other way a handler's response can fail its endpoint's
// encoding, with no `HttpApiSchemaError` behind it. It cannot stay the
// `HttpApiSchemaError` itself: that error is `Respondable` as an empty 400, and
// HttpApi turns a failure of it into a defect the router answers with exactly
// that 400. This one answers with the opaque JSON:API 500 `ServerErrors.respond`
// uses for every other server defect, and asks error reporters for `Error`
// severity; the original `HttpApiSchemaError` rides along as `cause`.
class ResponseEncodeError extends Schema.TaggedError<
  ResponseEncodeError,
  { readonly brand: unique symbol }
>()("effect-jsonapi/ResponseEncodeError", { message: Schema.String, cause: Schema.Defect() }) {
  override readonly [ErrorReporter.severity] = "Error" as const;

  [HttpServerRespondable.symbol]() {
    return errorResponse(SERVER_ERROR);
  }
}

// The 400 a request-validation failure answers with, under the request-part
// span every such failure emits.
const badRequestResponse = (part: RequestPart, document: typeof WireDocument.Type) =>
  Effect.succeed(
    HttpServerResponse.jsonUnsafe(document, { status: BadRequest.status, contentType: MEDIA_TYPE }),
  ).pipe(
    Effect.tap(() => Effect.annotateCurrentSpan({ "jsonapi.request_part": part })),
    Effect.withSpan(Span.schemaError),
  );

// A payload refusal other than the 400: one error object naming the member
// at `pointer`, under the same span as the 400 it replaces.
const payloadRefusal = (
  error: Pick<typeof Conflict | typeof Forbidden, "status" | "code" | "title">,
  detail: string,
  pointer: string,
) =>
  Effect.succeed(
    HttpServerResponse.jsonUnsafe(
      {
        errors: [
          {
            status: String(error.status),
            code: error.code,
            ...someMember("title", error.title),
            detail,
            source: { pointer },
          },
        ],
      },
      { status: error.status, contentType: MEDIA_TYPE },
    ),
  ).pipe(
    Effect.tap(() => Effect.annotateCurrentSpan({ "jsonapi.request_part": "Payload" })),
    Effect.withSpan(Span.schemaError),
  );

// The 409 a create or update answers a resource object of another `type`
// with (§Creating Resources → 409 Conflict: "A server MUST return 409 Conflict
// when processing a POST request in which the resource object's type is not
// among the type(s) that constitute the collection represented by the
// endpoint"; §Updating Resources → 409 Conflict likewise for a PATCH).
const conflictResponse = (type: string, served: ReadonlyArray<string>) =>
  payloadRefusal(
    Conflict,
    `Resource object type "${type}" is not served by this endpoint ` +
      `(expected ${served.map((name) => `"${name}"`).join(" or ")})`,
    "/data/type",
  );

// The 403 a create answers a client-generated id with when its payload does
// not support one (§Client-Generated IDs: "A server MUST return 403 Forbidden
// in response to an unsupported request to create a resource with a
// client-generated ID"), at the pointer `refusedClientIdPointer` reads off
// the issue: `/data/id` for `Resource.createPayload`,
// `/atomic:operations/N/data/id` for an `Atomic.AddOperation`. The
// payload decode stops at its first failure, so an atomic request is answered
// for the first operation that fails, whatever later ones send.
const clientIdResponse = (pointer: string) =>
  payloadRefusal(Forbidden, CLIENT_ID_UNSUPPORTED, pointer);

// A payload rejected at `/data/type` on an endpoint that declares the types it
// serves (`Endpoint.create` / `Endpoint.update`), whose body sent a string
// `type` none of them names: the `type` of the resource object that conflicts.
// Any other failure — a `type` missing or not a string, a body that is not
// JSON — is a malformed document, the 400.
const payloadConflict = Effect.fnUntraced(function* (
  endpoint: HttpApiEndpoint.Top,
  error: Schema.SchemaError,
) {
  const served = Context.getOption(endpoint.annotations, ServedTypes);
  if (Option.isNone(served) || !wireLeaves(error.issue).some((leaf) => isTypePath(leaf.wire))) {
    return Option.none<{ readonly type: string; readonly served: ReadonlyArray<string> }>();
  }
  const request = yield* HttpServerRequest;
  // The body HttpApi decoded, cached on the request, so this reads no stream.
  const body = yield* Effect.option(request.text);

  return Option.map(
    Option.flatMap(body, (text) => conflictingType(text, served.value)),
    (type) => ({ type, served: served.value }),
  );
});

// An update of the resource's own payload whose body names another `id`
// than its `:id` path parameter (§Updating Resources → 409 Conflict: "A
// server MUST return 409 Conflict when processing a PATCH request in which
// the resource object's type or id do not match the server's endpoint").
// Read before the payload decodes, so the handler never sees it.
const mismatchedId = Effect.fnUntraced(function* (endpoint: HttpApiEndpoint.Top) {
  const parameter = Context.getOption(endpoint.annotations, PathIdentified);
  if (Option.isNone(parameter))
    return Option.none<{ readonly id: string; readonly path: string }>();
  const pathId = Option.fromUndefinedOr((yield* HttpRouter.params)[parameter.value]);
  if (Option.isNone(pathId)) return Option.none();
  const request = yield* HttpServerRequest;
  // `text` is cached on the request, so the payload decode reads it again.
  const body = yield* Effect.option(request.text);

  return Option.map(
    Option.flatMap(body, (text) => conflictingId(text, pathId.value)),
    (id) => ({ id, path: pathId.value }),
  );
});

// The 400 for members or query parameters of an extension the endpoint
// supports and the request didn't name. Without `ext` they aren't the
// extension's, so passing them over would drop what the client meant.
const unnegotiatedResponse = (
  part: RequestPart,
  found: ReadonlyArray<Unnegotiated & { readonly source: Record.ReadonlyRecord<string, string> }>,
) =>
  badRequestResponse(part, {
    errors: found.map(({ name, source, uri }) => ({
      status: String(BadRequest.status),
      code: BadRequest.code,
      ...someMember("title", BadRequest.title),
      detail:
        `"${name}" belongs to the extension ${uri}, which the request does not name in the ` +
        `"ext" parameter of its ${part === "Query" ? "Accept or Content-Type" : "Content-Type"} header`,
      source,
    })),
  });

const parseBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

// What a request uses of its endpoint's extensions without negotiating them.
const unnegotiatedUse = Effect.fnUntraced(function* (
  request: HttpServerRequest,
  negotiated: Negotiated,
  parameters: ReadonlyArray<string>,
) {
  const queried = unnegotiatedParameters(parameters, negotiated);
  if (Array.isReadonlyArrayNonEmpty(queried)) {
    return Option.some(
      unnegotiatedResponse(
        "Query",
        queried.map((use) => ({ ...use, source: { parameter: use.name } })),
      ),
    );
  }
  const type = baseMediaType(request.headers["content-type"] ?? "");
  if (type !== MEDIA_TYPE && type !== "application/json") return Option.none();
  // `text` is cached on the request, so the payload decode reads it again.
  const body = yield* Effect.option(request.text);

  const members = body.pipe(
    Option.flatMap(parseBody),
    Option.filter(isJsonObject),
    Option.map((document) => unnegotiatedMembers(document, negotiated)),
    Option.filter(Array.isReadonlyArrayNonEmpty),
  );
  return Option.map(members, (found) =>
    unnegotiatedResponse(
      "Payload",
      found.map((use) => ({ ...use, source: { pointer: use.pointer } })),
    ),
  );
});

const idConflictResponse = ({ id, path }: { readonly id: string; readonly path: string }) =>
  payloadRefusal(
    Conflict,
    `Resource object id ${render(id)} does not match the endpoint's id ${render(path)}`,
    "/data/id",
  );

const transformSchemaError = (
  endpoint: HttpApiEndpoint.Top,
  error: HttpApiError.HttpApiSchemaError,
) => {
  const { kind } = error;
  if (isResponsePart(kind)) {
    return Effect.die(
      new ResponseEncodeError({
        message: `The handler's response failed to encode against its endpoint's schema (${kind})`,
        cause: error,
      }),
    );
  }
  const badRequest = badRequestResponse(kind, schemaErrorDocument(kind, error.cause));
  if (kind !== "Payload") return badRequest;
  const refused = Option.match(
    Array.findFirst(wireLeaves(error.cause.issue), refusedClientIdPointer),
    { onNone: () => badRequest, onSome: clientIdResponse },
  );
  return Effect.flatMap(payloadConflict(endpoint, error.cause), (conflict) =>
    Option.isSome(conflict)
      ? conflictResponse(conflict.value.type, conflict.value.served)
      : refused,
  );
};

// The encoded success as it stands, or the defect a full-linkage violation in
// it dies with. The message is the builders' (`Handlers.buildIncluded`), with
// what the builders could not see: that it is the encoded document that
// breaks the rule, most often through a relationship the schema drops.
// A parsed query's `[name, value]` pairs, a repeated parameter's values each
// its own pair.
const searchPairs = (
  params: Readonly<Record<string, string | ReadonlyArray<string>>>,
): ReadonlyArray<readonly [string, string]> =>
  Record.toEntries(params).flatMap(([name, value]) =>
    Array.map(Array.ensure(value), (one) => [name, one] as const),
  );

// The full-linkage defect for the `included` members `orphans` labels.
const linkageViolation = (orphans: ReadonlyArray<string>) =>
  new ResponseEncodeError({
    message:
      `JSON:API full linkage violation: included ${orphans.length === 1 ? "resource" : "resources"} ` +
      `${orphans.map((label) => `"${label}"`).join(", ")} ` +
      `${orphans.length === 1 ? "is" : "are"} not reachable from the primary data through resource linkage ` +
      `in the document as encoded against its endpoint's schema, which drops any relationship the ` +
      `resource does not declare (https://jsonapi.org/format/1.1/#document-compound-documents)`,
    cause: undefined,
  });

// The sparse-fieldset defect for the fields `excluded` names.
const fieldsetViolation = (excluded: ReadonlyArray<ExcludedField>) =>
  new ResponseEncodeError({
    message:
      `JSON:API sparse fieldset violation: the response includes ` +
      `${excluded.map(({ type, id, field }) => `"${field}" of ${type}:${id}`).join(", ")}, ` +
      `which the request's fields[TYPE] excludes ` +
      `(https://jsonapi.org/format/1.1/#fetching-sparse-fieldsets)`,
    cause: undefined,
  });

// The encoded success read back once for both checks. The request's sparse
// fieldsets are applied ("project"), or a document carrying an excluded field
// dies ("verify"), or left to the handler ("handler"). Then, under
// `checkLinkage`, a full-linkage violation in the document as it will be sent
// dies; `fields` exempts a relationship a fieldset excludes (§Compound
// Documents). A body neither check needs is never parsed.
const checkEncoded = (
  response: HttpServerResponse.HttpServerResponse,
  fields: Fieldsets,
  mode: SparseFieldsets,
  checkLinkage: boolean,
): Effect.Effect<HttpServerResponse.HttpServerResponse> => {
  const sparse = mode !== "handler" && !Record.isEmptyReadonlyRecord(fields);
  if (!sparse && !checkLinkage) return Effect.succeed(response);
  // A document with no `included` member can't break full linkage.
  const wanted = (text: string) => sparse || text.includes('"included"');
  return Option.match(encodedDocument(response, wanted), {
    onNone: () => Effect.succeed(response),
    onSome: (document) => {
      const projection = sparse ? projectDocument(document, fields) : Option.none();
      if (Option.isSome(projection) && mode === "verify") {
        return Effect.die(fieldsetViolation(projection.value.excluded));
      }
      const sent = Option.match(projection, {
        onNone: () => ({ document, response }),
        onSome: ({ document }) => ({ document, response: withDocument(response, document) }),
      });
      if (!checkLinkage) return Effect.succeed(sent.response);
      return Array.match(unlinkedLabels(sent.document, fields), {
        onEmpty: () => Effect.succeed(sent.response),
        onNonEmpty: (orphans) => Effect.die(linkageViolation(orphans)),
      });
    },
  });
};

const preconditionResponse = (error: PreconditionFailed | PreconditionRequired) =>
  HttpServerResponse.jsonUnsafe(toDocument(error), {
    status:
      error instanceof PreconditionFailed ? PreconditionFailed.status : PreconditionRequired.status,
    contentType: MEDIA_TYPE,
  });

// A write precondition is decided before the handler, so a malformed or
// missing required validator can never reach a store. The store checks the
// parsed header again against the current version atomically.
const writePreconditionRefusal = (
  request: typeof HttpServerRequest.Service,
  declaration: Option.Option<ConditionalDeclaration>,
  policy: ConditionalRequests,
): Option.Option<HttpServerResponse.HttpServerResponse> => {
  if (policy.validators !== "version" || Option.isNone(declaration)) return Option.none();
  const preconditions = declaration.value.preconditions;
  if (preconditions === false) return Option.none();
  const header = Headers.get(request.headers, "if-match");
  if (Option.isNone(header)) {
    return preconditions === "required"
      ? Option.some(preconditionResponse(new PreconditionRequired()))
      : Option.none();
  }
  return Option.isNone(parseIfMatch(header.value))
    ? Option.some(preconditionResponse(new PreconditionFailed()))
    : Option.none();
};

const resourceGraph = (root: AnyResource): ReadonlyArray<AnyResource> => {
  const seen = MutableHashSet.empty<AnyResource>();
  const resources: Array<AnyResource> = [];
  const visit = (resource: AnyResource): void => {
    if (MutableHashSet.has(seen, resource)) return;
    MutableHashSet.add(seen, resource);
    resources.push(resource);
    Array.forEach(directTargets(resource), visit);
  };
  visit(root);
  return resources;
};

const canonicalQuery = (
  endpoint: HttpApiEndpoint.Top,
  params: typeof ParsedSearchParams.Service,
): string =>
  endpoint.query === undefined
    ? ""
    : serialise(orderPairs(params, declaredKeys(endpoint.query.ast)));

const digestValidator = (digest: typeof Digest.Digest.Service, text: string): Effect.Effect<Etag> =>
  Effect.map(digest.digestHex(Digest.sha256, new TextEncoder().encode(text)), (value): Etag => ({
    _tag: "Weak",
    value,
  }));

// The counts a `?withCount=` request put in the primary resource's
// relationships, as text: they change while the resource's version doesn't,
// so a validator has to cover them. None for a request that asks for none.
const countsOf = (
  data: Record.ReadonlyRecord<string, unknown>,
  counted: boolean,
): Option.Option<string> =>
  counted && Predicate.hasProperty(data, "relationships") && Predicate.isObject(data.relationships)
    ? Option.some(
        render(
          Array.map(
            Record.toEntries<string, unknown>({ ...data.relationships }),
            ([name, member]) => [name, Predicate.hasProperty(member, "meta") ? member.meta : null],
          ),
        ),
      )
    : Option.none();

const versionValidator = (
  response: HttpServerResponse.HttpServerResponse,
  declaration: ConditionalDeclaration,
  query: string,
  counted: boolean,
  digest: typeof Digest.Digest.Service,
): Effect.Effect<Option.Option<Etag>> => {
  const document = encodedDocument(response, () => true);
  if (Option.isNone(document)) return Effect.succeedNone;
  const data = document.value["data"];
  if (data === undefined || !isJsonObject(data)) return Effect.succeedNone;
  const primary = Version.fromWire(declaration.resource, data);
  if (Option.isNone(primary)) return Effect.succeedNone;
  const counts = countsOf(data, counted);
  const included = document.value["included"] ?? [];
  if (!globalThis.Array.isArray(included)) return Effect.succeedNone;
  if (Array.isReadonlyArrayEmpty(included) && Option.isNone(counts))
    return Effect.succeedSome(primary.value);
  const graph = resourceGraph(declaration.resource);
  const versions = Option.all(
    included.map((member) => {
      if (!Predicate.hasProperty(member, "type") || !Predicate.isString(member.type))
        return Option.none<Etag>();
      const resource = graph.find((candidate) => candidate.type === member.type);
      return resource === undefined ? Option.none<Etag>() : Version.fromWire(resource, member);
    }),
  );
  if (Option.isNone(versions)) return Effect.succeedNone;
  const primaryVersion = Version.wire(declaration.resource, data);
  if (Option.isNone(primaryVersion)) return Effect.succeedNone;
  return Effect.asSome(
    digestValidator(
      digest,
      render([
        primaryVersion.value,
        query,
        versions.value.map((tag) => tag.value),
        ...Option.toArray(counts),
      ]),
    ),
  );
};

const currentValidator = (
  response: HttpServerResponse.HttpServerResponse,
  mode: "weak-body" | "version",
  declaration: Option.Option<ConditionalDeclaration>,
  query: string,
  counted: boolean,
  digest: typeof Digest.Digest.Service,
): Effect.Effect<Option.Option<Etag>> => {
  if (mode === "version") {
    return Option.isNone(declaration)
      ? Effect.succeedNone
      : versionValidator(response, declaration.value, query, counted, digest);
  }
  return Option.match(bodyText(response), {
    onNone: () => Effect.succeedNone,
    onSome: (text) => Effect.asSome(digestValidator(digest, text)),
  });
};

const notModified = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.empty({
    status: 304,
    headers: Headers.removeMany(response.headers, ["content-type", "content-length"]),
    cookies: response.cookies,
  });

const cacheValidated = (
  response: HttpServerResponse.HttpServerResponse,
  current: Option.Option<Etag>,
  policy: ConditionalRequests,
): HttpServerResponse.HttpServerResponse => {
  const validated = Option.match(current, {
    onNone: () => response,
    onSome: (tag) => HttpServerResponse.setHeader(response, "etag", formatEtag(tag)),
  });
  return policy.cacheControl === undefined
    ? validated
    : HttpServerResponse.setHeader(validated, "cache-control", policy.cacheControl);
};

const readPreconditionRefusal = (
  request: typeof HttpServerRequest.Service,
  declaration: Option.Option<ConditionalDeclaration>,
  current: Option.Option<Etag>,
): Option.Option<HttpServerResponse.HttpServerResponse> => {
  const match = Headers.get(request.headers, "if-match");
  if (Option.isNone(match) || !Option.exists(declaration, (own) => own.conditional)) {
    return Option.none();
  }
  const precondition = parseIfMatch(match.value);
  const accepted =
    Option.isSome(precondition) &&
    (precondition.value === "*" ||
      Option.exists(current, (tag) => matchesIfMatch(precondition.value, tag)));
  return accepted ? Option.none() : Option.some(preconditionResponse(new PreconditionFailed()));
};

const readNotModified = (
  request: typeof HttpServerRequest.Service,
  current: Option.Option<Etag>,
  response: HttpServerResponse.HttpServerResponse,
): Option.Option<HttpServerResponse.HttpServerResponse> => {
  const noneMatch = Headers.get(request.headers, "if-none-match");
  if (Option.isNone(noneMatch)) return Option.none();
  const matched =
    noneMatch.value.trim() === "*" ||
    Option.exists(current, (tag) => ifNoneMatch(noneMatch.value, tag));
  return matched ? Option.some(notModified(response)) : Option.none();
};

// Evaluate If-Match first (RFC 9110 §13.2.2), then If-None-Match. The response
// has already been projected, so a weak-body tag covers the exact bytes sent.
const conditionalResponse = (
  response: HttpServerResponse.HttpServerResponse,
  request: typeof HttpServerRequest.Service,
  endpoint: HttpApiEndpoint.Top,
  params: typeof ParsedSearchParams.Service,
  declaration: Option.Option<ConditionalDeclaration>,
  policy: ConditionalRequests,
  digest: typeof Digest.Digest.Service,
): Effect.Effect<HttpServerResponse.HttpServerResponse> => {
  const read = request.method === "GET" || request.method === "HEAD";
  const mode =
    policy.validators === "weak-body"
      ? "weak-body"
      : policy.validators === "version" && Option.exists(declaration, (own) => own.conditional)
        ? "version"
        : false;
  if (!read || mode === false || response.status < 200 || response.status >= 300) {
    return Effect.succeed(response);
  }
  const counted = Option.exists(
    Option.flatMap(Option.fromUndefinedOr(endpoint.query), (query) => countParameter(query.ast)),
    ({ name }) => Record.has(params, name),
  );
  return Effect.flatMap(
    currentValidator(
      response,
      mode,
      declaration,
      canonicalQuery(endpoint, params),
      counted,
      digest,
    ),
    (current) => {
      const cached = cacheValidated(response, current, policy);
      const refused = readPreconditionRefusal(request, declaration, current);
      if (Option.isSome(refused)) return Effect.succeed(refused.value);
      const revalidated = readNotModified(request, current, cached);
      return Effect.succeed(Option.getOrElse(revalidated, () => cached));
    },
  );
};

/**
 * Creates the live {@link SchemaErrors} implementation, optionally accepting
 * extra query parameters the check would reject — all-lowercase names, an
 * extension's, illegal member names (see
 * {@link QueryParameterOptions.allowedQueryParameters}; `_` by default).
 *
 * Before the endpoint decodes anything, every request's query parameter
 * names are checked with {@link checkQueryParameters} against the names the
 * endpoint's query schema declares: a parameter whose family base name is made
 * only of a-z, names an extension's parameter (`ext:param`) or is not a legal
 * member name (`foo!`), that is neither one of the specification's families
 * nor declared nor allowed, is answered with the JSON:API 400 naming it in
 * `source.parameter` (JSON:API 1.1 §Query Parameters), and so is a parameter
 * of one of the specification's families — `include`, `fields[TYPE]`,
 * `sort`, `page[…]`, `filter[…]` — the endpoint does not declare with at
 * least one legal value (§Inclusion of Related Resources; §Sorting on a
 * collection endpoint; the general §Implementation-Specific Query
 * Parameters rule otherwise), as is a member of a `page` or `filter` family
 * the endpoint declares other members of but not that one (`filter[stauts]`
 * beside a declared `filter[status]`, under the general rule), and a
 * bracketed `include[…]` / `sort[…]` beside a declared bare `include` /
 * `sort` (`include[]`, `sort[title]`; JSON:API defines only the bare
 * parameter, so the general rule applies). Then every request validation
 * failure is answered as {@link SchemaErrors} describes.
 *
 * The `Endpoint` constructors attach {@link SchemaErrors} after
 * {@link ContentNegotiation}, which makes it the outer of the two, so this
 * check runs first: a request that both carries a reserved parameter and
 * fails §5 negotiation is answered with the 400, not the 406 or 415.
 *
 * Throws {@link InvalidAllowedQueryParameter}, when called, for an
 * `allowedQueryParameters` entry that is not a family base name the check
 * would reject, or that names one of the specification's families (`include`,
 * `fields`, `sort`, `page`, `filter`) or a bracketed name of one
 * (`page[size]`, `include[]`).
 *
 * Then every 2xx document the endpoint encoded is projected to the request's
 * sparse fieldsets ({@link SchemaErrorsOptions.sparseFieldsets}) and checked
 * for full linkage, unless `checkLinkage` is `false`
 * ({@link SchemaErrorsOptions.checkLinkage}).
 *
 * {@link SchemaErrors} is `layerSchemaErrors()`; {@link layerWith} takes
 * the same options. A host that negotiates content itself composes this with
 * {@link layerContentNegotiationPassthrough} and {@link layerCreatedLocation}, as the
 * example does.
 *
 * @example
 * ```ts
 * import { Layer } from "effect"
 * import { Middleware } from "@thomasfosterau/effect-jsonapi"
 *
 * const HandlersLive: Layer.Layer<never> = Layer.empty
 *
 * // The host's URL space carries its own `?lang=` through to the api; keep
 * // the default `_` (jQuery's cache-buster) beside it.
 * const ApiLive = Layer.mergeAll(HandlersLive).pipe(
 *   Layer.provideMerge(
 *     Layer.mergeAll(
 *       Middleware.layerContentNegotiationPassthrough,
 *       Middleware.layerSchemaErrors({ allowedQueryParameters: ["_", "lang"] }),
 *       Middleware.layerCreatedLocation
 *     )
 *   )
 * )
 * ```
 *
 * @since 0.27.0
 * @category constructors
 */
export const layerSchemaErrors = (options?: SchemaErrorsOptions): Layer.Layer<SchemaErrors> => {
  // Checked here, so a misspelt entry fails when it is passed; one read
  // from `JsonApiConfig` is checked when the layer is built.
  const explicit = Option.map(
    Option.fromUndefinedOr(options?.allowedQueryParameters),
    (allowedQueryParameters) => allowedBaseNames({ allowedQueryParameters }),
  );
  return Layer.effect(
    SchemaErrors,
    Effect.flatMap(Effect.service(Digest.Digest), (digest) =>
      Effect.zipWith(
        Effect.service(JsonApiConfig),
        Effect.service(SchemaErrorTransform),
        (config, transform) =>
          schemaErrorsMiddleware(
            {
              allowedQueryParameters: Option.getOrElse(explicit, () => allowedBaseNames(config)),
              extensions: config.extensions,
              unknownQueryParameters:
                options?.unknownQueryParameters ?? config.unknownQueryParameters,
              checkLinkage: options?.checkLinkage ?? config.checkLinkage,
              varyAccept: options?.varyAccept ?? config.varyAccept,
              sparseFieldsets: options?.sparseFieldsets ?? config.sparseFieldsets,
              unknownFieldsetMembers:
                options?.unknownFieldsetMembers ?? config.unknownFieldsetMembers,
              conditionalRequests: options?.conditionalRequests ?? config.conditionalRequests,
            },
            transform,
            digest,
          ),
      ),
    ),
  ).pipe(Layer.provide(schemaErrorTransformLayer), Layer.provide(Digest.layerWebCrypto));
};

// The policies `layerSchemaErrors` resolved from its options and
// `JsonApiConfig`.
interface SchemaErrorsPolicy {
  readonly extensions: ReadonlyArray<string>;
  readonly allowedQueryParameters: ReadonlyArray<string>;
  readonly unknownQueryParameters: UnknownQueryParameters;
  readonly checkLinkage: boolean;
  readonly varyAccept: boolean;
  readonly sparseFieldsets: SparseFieldsets;
  readonly unknownFieldsetMembers: UnknownFieldsetMembers;
  readonly conditionalRequests: ConditionalRequests;
}

// The request's query parameters with every sparse fieldset the endpoint can
// honour narrowed to the names it declares, and every `fields[TYPE]` it
// can't dropped: `unknownFieldsetMembers: "ignore"`. An endpoint that
// declares no fieldset keeps them all, for the 400.
const honouredFieldsets = (
  endpoint: HttpApiEndpoint.Top,
  declared: ReadonlyArray<string>,
  params: typeof ParsedSearchParams.Service,
): typeof ParsedSearchParams.Service => {
  const query = endpoint.query;
  if (query === undefined || !Array.some(declared, (name) => Option.isSome(fieldsetType(name)))) {
    return params;
  }
  return Record.filterMap(params, (value, name) =>
    Option.match(fieldsetType(name), {
      onNone: () => Result.succeed(value),
      onSome: (type) =>
        !declared.includes(name)
          ? Result.failVoid
          : Option.match(fieldsetValues(query.ast, type), {
              onNone: () => Result.succeed(value),
              onSome: (known) => {
                const narrow = (one: string) =>
                  Array.filter(one.split(","), (field) => known.includes(field)).join(",");
                return Result.succeed(
                  Predicate.isString(value) ? narrow(value) : Array.map(value, narrow),
                );
              },
            }),
    }),
  );
};

// The policy one endpoint of one group is served with: the layer's, under
// the group's and the endpoint's `JsonApiConfig.Override`. Annotations are
// fixed once the api is built, so each pair resolves once.
const servedPolicy = (layer: SchemaErrorsPolicy) => {
  const cache = new WeakMap<object, WeakMap<object, SchemaErrorsPolicy>>();
  return (group: HttpApiGroup.Top, endpoint: HttpApiEndpoint.Top): SchemaErrorsPolicy => {
    const byGroup = cache.get(endpoint) ?? new WeakMap<object, SchemaErrorsPolicy>();
    cache.set(endpoint, byGroup);
    const cached = byGroup.get(group);
    if (cached !== undefined) return cached;
    const own = resolvePolicy<Options>({}, group, endpoint);
    const policy: SchemaErrorsPolicy = {
      ...resolvePolicy(layer, group, endpoint),
      allowedQueryParameters:
        own.allowedQueryParameters === undefined
          ? layer.allowedQueryParameters
          : allowedBaseNames(own),
    };
    byGroup.set(group, policy);
    return policy;
  };
};

// Effect's schema-error seam: the catch `SchemaErrors` answers decode and
// encode failures through, built by `HttpApiMiddleware.layerSchemaErrorTransform`.
class SchemaErrorTransform extends HttpApiMiddleware.Service<SchemaErrorTransform>()(
  "effect-jsonapi/SchemaErrors/Transform",
  { error: BadRequest.wire },
) {}

const schemaErrorTransformLayer = HttpApiMiddleware.layerSchemaErrorTransform(
  SchemaErrorTransform,
  (error, { endpoint }) => transformSchemaError(endpoint, error),
);

const schemaErrorsMiddleware = (
  layer: SchemaErrorsPolicy,
  transform: typeof SchemaErrorTransform.Service,
  digest: typeof Digest.Digest.Service,
): typeof SchemaErrors.Service => {
  const served = servedPolicy(layer);
  // Untraced: the middleware's span surface is `Span.schemaError` alone.
  return Effect.fnUntraced(function* (requested, { endpoint, group }) {
    const {
      allowedQueryParameters,
      extensions,
      unknownQueryParameters,
      checkLinkage,
      varyAccept,
      sparseFieldsets,
      unknownFieldsetMembers,
      conditionalRequests,
    } = served(group, endpoint);
    yield* registerVaryAccept(varyAccept);
    const declared = declaredFor(endpoint);
    const received = yield* ParsedSearchParams;
    const params =
      unknownFieldsetMembers === "ignore" && Option.isSome(declared)
        ? honouredFieldsets(endpoint, declared.value, received)
        : received;
    // The handler decodes the narrowed query, when there is one.
    const httpEffect =
      params === received
        ? requested
        : Effect.provideService(requested, ParsedSearchParams, params);
    if (Option.isSome(declared)) {
      const rejected = rejectQueryParameters(
        Record.keys(params),
        declared.value,
        allowedQueryParameters,
        unknownQueryParameters,
      );
      if (Option.isSome(rejected)) return yield* badRequestResponse("Query", rejected.value);
    }
    const request = yield* HttpServerRequest;
    const own = declaredExtensions(endpoint);
    const negotiated = negotiatedExtensions(own, request.headers, [
      ...extensions,
      ...annotatedExtensions(endpoint),
    ]);
    if (Array.isReadonlyArrayNonEmpty(own)) {
      const unnegotiated = yield* unnegotiatedUse(request, negotiated, Record.keys(received));
      if (Option.isSome(unnegotiated)) return yield* unnegotiated.value;
    }
    const mismatched = yield* mismatchedId(endpoint);
    if (Option.isSome(mismatched)) return yield* idConflictResponse(mismatched.value);
    const conditional = Context.getOption(endpoint.annotations, ConditionalAnnotation);
    const refused = writePreconditionRefusal(request, conditional, conditionalRequests);
    if (Option.isSome(refused)) return yield* Effect.succeed(refused.value);
    const fields = requestedFieldsets(searchPairs(params));
    // The fieldset and linkage checks read the encoded success only: a
    // defect they die with passes `catch`, which sees failures alone.
    return yield* transform(
      Effect.flatMap(httpEffect, (response) =>
        Effect.flatMap(checkEncoded(response, fields, sparseFieldsets, checkLinkage), (checked) =>
          conditionalResponse(
            applyExtensions(checked, negotiated),
            request,
            endpoint,
            params,
            conditional,
            conditionalRequests,
            digest,
          ),
        ),
      ),
      { endpoint, group },
    );
  });
};

/**
 * Answers a 201 create with a `Location` header (JSON:API v1.1 §Creating
 * Resources → 201 Created), derived from the document the endpoint encoded:
 * the created resource's `data.links.self`, else the document's top-level
 * `links.self`, copied verbatim (a link object contributes its `href`). So
 * when the resource carries `links.self`, the two match by construction, as
 * the spec requires.
 *
 * Only a 201 is touched: a create answering another `status`, a response that
 * already carries `Location`, a body that is not JSON (or not settled bytes,
 * such as a stream), and a document naming no usable `self` link — none, or
 * one that is not a URI-reference — all pass through unchanged. It never
 * fails a request.
 *
 * `Endpoint.create` — and so `Endpoint.resource` / `Group.resource` — attaches
 * it inside `Idempotency.Middleware`, so a recorded 201 keeps its `Location`
 * and a replay returns it. {@link layer}, {@link layerWith} and
 * {@link layerHostNegotiated} provide {@link layerCreatedLocation}, and so do
 * `Registry.layer` / `Registry.webHandler`, beneath any `middleware` they are
 * given; any other api that composes its own middleware set adds it beside
 * the others.
 *
 * @since 0.17.0
 * @category services
 */
export class CreatedLocation extends HttpApiMiddleware.Service<CreatedLocation>()(
  "effect-jsonapi/CreatedLocation",
) {}

/**
 * The live {@link CreatedLocation} implementation. Part of {@link layer},
 * {@link layerWith} and {@link layerHostNegotiated}; provide it yourself only
 * beside a middleware set of your own.
 *
 * @example
 * ```ts
 * import { Layer } from "effect"
 * import { Middleware } from "@thomasfosterau/effect-jsonapi"
 *
 * const HandlersLive: Layer.Layer<never> = Layer.empty
 *
 * // `Middleware.layer`, spelled out piece by piece.
 * const ApiLive = Layer.mergeAll(HandlersLive).pipe(
 *   Layer.provideMerge(
 *     Layer.mergeAll(
 *       Middleware.layerContentNegotiation(),
 *       Middleware.layerSchemaErrors(),
 *       Middleware.layerCreatedLocation
 *     )
 *   )
 * )
 * ```
 *
 * @since 0.27.0
 * @category layers
 */
export const layerCreatedLocation: Layer.Layer<CreatedLocation> = Layer.succeed(
  CreatedLocation,
  (httpEffect) => Effect.map(httpEffect, withCreatedLocation),
);

/**
 * Options for {@link layerMethodOverride}.
 *
 * @since 0.30.0
 * @category models
 */
export interface MethodOverrideOptions {
  /**
   * The methods a `POST` may name in `X-HTTP-Method-Override`, compared
   * case-insensitively. A `POST` naming anything else is routed as the `POST`
   * it is.
   */
  readonly allow: ReadonlyArray<string>;
}

// `method` is a getter over the transport request, so a view naming another
// method is the only place it can change — and `HttpRouter` dispatches on the
// request service, before any route middleware runs.
const asMethod = (
  request: typeof HttpServerRequest.Service,
  method: string,
): typeof HttpServerRequest.Service =>
  Object.create(request, { method: { value: method, enumerable: true } });

// Only a POST carries an override: the header exists for clients whose
// transport cannot send the method, and a GET that named one would be a
// different request than the one the client's middleware chain inspected.
const overridden = (
  request: typeof HttpServerRequest.Service,
  allow: ReadonlyArray<string>,
): Option.Option<typeof HttpServerRequest.Service> =>
  request.method !== "POST"
    ? Option.none()
    : Headers.get(request.headers, HEADER).pipe(
        Option.map((method) => method.trim().toUpperCase()),
        Option.filter((method) => allow.includes(method)),
        Option.map((method) => asMethod(request, method)),
      );

/**
 * Support for clients that cannot send `PATCH` (or `DELETE`): a `POST` carrying
 * `X-HTTP-Method-Override` is routed as the method it names, per
 * [jsonapi.org](https://jsonapi.org/recommendations/#supporting-clients-lacking-patch) —
 * before routing, so the endpoint's own route is the one that matches.
 *
 * **Details**
 *
 * The override is installed on the router rather than on the `HttpApi`: route
 * matching happens first, so an `HttpApiMiddleware` would run only for a route
 * the `POST` had already failed to match. Merge this layer beside the api's
 * routes — `Layer.provide` would ask the api to satisfy the layer's own
 * `HttpRouter` requirement.
 *
 * Only a `POST` is overridden, and only with a method in `allow`; every other
 * request, and every other value of the header, routes as sent. `Vary` is
 * untouched. The override is the server's half of the arrangement —
 * `Client.make`'s `methodOverride` is the client's.
 *
 * **CORS**
 *
 * `X-HTTP-Method-Override` is not a CORS-safelisted request header, so a
 * browser client's `POST` is preceded by a preflight, and the header must be
 * named in `Access-Control-Allow-Headers` or the browser drops the request
 * before it is sent: `HttpRouter.cors({ allowedHeaders: ["x-http-method-override"] })`,
 * or the equivalent at your proxy. The preflight also has to allow `POST`. A
 * server that only allows the methods it routes — `PATCH` on its own — rejects
 * the preflight for the `POST` that carries the override.
 *
 * @example
 * ```ts
 * import { Layer } from "effect"
 * import { Middleware } from "@thomasfosterau/effect-jsonapi"
 *
 * // `ArticlesLive` etc. are your `HttpApiBuilder` group implementations.
 * const ArticlesLive: Layer.Layer<never> = Layer.empty
 *
 * // Merged beside the routes, so the override is in place before they match.
 * const ApiLive = Layer.mergeAll(
 *   ArticlesLive,
 *   Middleware.layerMethodOverride({ allow: ["PATCH"] })
 * )
 * ```
 *
 * @since 0.30.0
 * @category layers
 */
export const layerMethodOverride = (
  options: MethodOverrideOptions,
): Layer.Layer<never, never, HttpRouter.HttpRouter> => {
  const allow = Array.map(options.allow, (method) => method.trim().toUpperCase());
  return HttpRouter.middleware(
    (httpEffect) =>
      Effect.flatMap(HttpServerRequest, (request) =>
        Option.match(overridden(request, allow), {
          onNone: () => httpEffect,
          onSome: (overridden) => Effect.provideService(httpEffect, HttpServerRequest, overridden),
        }),
      ),
    { global: true },
  );
};

/**
 * A {@link ContentNegotiation} implementation that performs **no** §5 checks —
 * for apis whose host already negotiated content upstream.
 *
 * The `Endpoint` constructors attach {@link ContentNegotiation} to every
 * endpoint, so an `HttpApi` built from them cannot be provided without it.
 * That is the right default — compliance can't be forgotten — but it assumes
 * the api owns negotiation. A host that serves JSON:API alongside HTML on one
 * URL space negotiates in its own hook instead (see {@link negotiate}), and
 * running §5 twice is at best redundant and at worst contradictory: a host that
 * deliberately accepts `Accept: application/json` for its api would have those
 * requests rejected with a 406 by the middleware after the hook admitted them.
 *
 * Providing this layer in place of {@link layerContentNegotiation} satisfies the
 * endpoints' requirement while leaving the host the single negotiating
 * authority. Nothing else changes — {@link SchemaErrors} and every endpoint's
 * schemas, errors and documents are untouched. Use
 * {@link layerHostNegotiated} for the whole set.
 *
 * Reach for this only when something upstream genuinely enforces §5; on an api
 * that owns its own URLs, {@link layer} remains the correct choice.
 *
 * @since 0.27.0
 * @category layers
 */
export const layerContentNegotiationPassthrough: Layer.Layer<ContentNegotiation> = Layer.effect(
  ContentNegotiation,
  Effect.succeed<typeof ContentNegotiation.Service>((httpEffect) => httpEffect),
);

/**
 * Everything a JSON:API api needs to run **when its host negotiates content**:
 * {@link layerContentNegotiationPassthrough} plus the live {@link SchemaErrors} and
 * {@link CreatedLocation}.
 *
 * The drop-in replacement for {@link layer} in an application whose framework
 * hook has already applied §5 — typically with {@link negotiate}, so the rules
 * are the package's either way.
 *
 * @example
 * ```ts
 * import { Layer } from "effect"
 * import { Middleware } from "@thomasfosterau/effect-jsonapi"
 *
 * // `ArticlesLive` etc. are your `HttpApiBuilder.group(...)` implementations.
 * const ArticlesLive: Layer.Layer<never> = Layer.empty
 *
 * // The surrounding framework hook ran `Middleware.negotiate` already, so the
 * // api itself does not re-negotiate — it still emits JSON:API 400s.
 * const ApiLive = Layer.mergeAll(ArticlesLive).pipe(
 *   Layer.provideMerge(Middleware.layerHostNegotiated)
 * )
 * ```
 *
 * @since 0.7.0
 * @category layers
 */
export const layerHostNegotiated: Layer.Layer<ContentNegotiation | SchemaErrors | CreatedLocation> =
  Layer.mergeAll(layerContentNegotiationPassthrough, layerSchemaErrors(), layerCreatedLocation);

/**
 * Everything a JSON:API api needs to run — the live {@link ContentNegotiation},
 * {@link SchemaErrors} and {@link CreatedLocation}: provide this layer
 * alongside your `HttpApiBuilder` group implementations.
 *
 * Its policies are `JsonApiConfig`'s, read when the layer is built: provide
 * `JsonApiConfig.layer(…)` beneath it to change them api-wide, or use
 * {@link layerWith} to set them here.
 *
 * @example
 * ```ts
 * import { Layer } from "effect"
 * import { Middleware } from "@thomasfosterau/effect-jsonapi"
 *
 * // `UsersLive` etc. are your `HttpApiBuilder.group(...)` implementations.
 * const UsersLive: Layer.Layer<never> = Layer.empty
 *
 * // Provide the JSON:API middleware *into* the handler groups so every
 * // endpoint's middleware requirement is satisfied.
 * const ApiLive = Layer.mergeAll(UsersLive).pipe(
 *   Layer.provideMerge(Middleware.layer)
 * )
 * ```
 *
 * @since 0.1.0
 * @category layers
 */
export const layer: Layer.Layer<ContentNegotiation | SchemaErrors | CreatedLocation> =
  Layer.mergeAll(layerContentNegotiation(), layerSchemaErrors(), layerCreatedLocation);

/**
 * Like {@link layer}, with options — content-negotiation options, required
 * when the api uses JSON:API extensions, and the query-parameter options of
 * {@link layerSchemaErrors} (`allowedQueryParameters`, for a host that must
 * accept its own all-lowercase, extension or illegally named parameters,
 * and `checkLinkage`, which turns off the full-linkage check on the encoded
 * response; since 0.17.0), and `acceptWithoutJsonApi` (since 0.23.0). Each
 * option overrides the api-wide `JsonApiConfig`; one left out is read from
 * it when the layer is built, as {@link layer} reads every one.
 *
 * Throws {@link InvalidAllowedQueryParameter}, when called, for an
 * `allowedQueryParameters` entry that is not a family base name the check
 * would reject, or that names one of the specification's families or a
 * bracketed name of one.
 *
 * @example
 * ```ts
 * import { Layer } from "effect"
 * import { Atomic, Middleware } from "@thomasfosterau/effect-jsonapi"
 *
 * const HandlersLive: Layer.Layer<never> = Layer.empty
 *
 * // Accept the atomic operations extension's media type.
 * const ApiLive = Layer.mergeAll(HandlersLive).pipe(
 *   Layer.provideMerge(
 *     Middleware.layerWith({ extensions: [Atomic.EXTENSION_URI] })
 *   )
 * )
 * ```
 *
 * @since 0.1.0
 * @category layers
 */
export const layerWith = (
  options: ContentNegotiationOptions & SchemaErrorsOptions,
): Layer.Layer<ContentNegotiation | SchemaErrors | CreatedLocation> =>
  Layer.mergeAll(
    layerContentNegotiation(options),
    layerSchemaErrors(options),
    layerCreatedLocation,
  );

// ---------------------------------------------------------------------------
// Deprecated names
// ---------------------------------------------------------------------------

/**
 * @deprecated Use {@link layerContentNegotiation}.
 * @since 0.1.0
 * @category layers
 */
export const ContentNegotiationLive: Layer.Layer<ContentNegotiation> = layerContentNegotiation();

/**
 * @deprecated Use {@link layerContentNegotiation}.
 * @since 0.1.0
 * @category constructors
 */
export const contentNegotiationLayer: typeof layerContentNegotiation = layerContentNegotiation;

/**
 * @deprecated Use {@link layerContentNegotiationPassthrough}.
 * @since 0.7.0
 * @category layers
 */
export const ContentNegotiationPassthrough: Layer.Layer<ContentNegotiation> =
  layerContentNegotiationPassthrough;

/**
 * @deprecated Use {@link layerSchemaErrors}.
 * @since 0.1.0
 * @category layers
 */
export const SchemaErrorsLive: Layer.Layer<SchemaErrors> = layerSchemaErrors();

/**
 * @deprecated Use {@link layerSchemaErrors}.
 * @since 0.17.0
 * @category constructors
 */
export const schemaErrorsLayer: typeof layerSchemaErrors = layerSchemaErrors;

/**
 * @deprecated Use {@link layerCreatedLocation}.
 * @since 0.17.0
 * @category layers
 */
export const CreatedLocationLive: Layer.Layer<CreatedLocation> = layerCreatedLocation;
