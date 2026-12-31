/**
 * Client-side helpers: content negotiation, error-document decoding and
 * include narrowing.
 *
 * A JSON:API client needs three things this package can own on its behalf, and
 * that every consumer otherwise re-derives:
 *
 *   - **Negotiation.** A client derived by `HttpApiClient.make` sends no
 *     `Accept` header at all, and no `Content-Type` on a bodyless mutation such
 *     as `DELETE` (a payload-carrying `POST` gets one from its body schema).
 *     That misses the spec's client responsibilities on both counts, and leaves
 *     a host that serves HTML and JSON:API on one origin nothing to select on —
 *     so every consumer writes the same request transform. {@link make} is that
 *     transform pre-applied; {@link transform} applies it to an existing
 *     `HttpClient`, {@link jsonApiHeaders} to a single request, and
 *     {@link mediaType} builds the header value itself.
 *   - **Error documents.** {@link decodeErrorDocument} is the one best-effort
 *     decoder — a non-conforming body (HTML from a proxy, a truncated payload,
 *     an opaque 502) degrades to `Option.none()` rather than throwing a second
 *     error inside the error path. {@link errorDocument} reaches it from a
 *     failed call's `HttpClientError`, and {@link errorMessage} takes the first
 *     human-readable message out of the result.
 *   - **Include narrowing.** {@link narrowIncluded}, below.
 *
 * ## One decoder, one media type
 *
 * The surface is shaped so that a façade-served error and a network-served
 * error for the same URL are indistinguishable to the client *by construction*,
 * rather than by two implementations agreeing:
 *
 *   - {@link decodeErrorDocument} takes a **body**, not a response. It is the
 *     supported entry point, not an implementation detail of the cause-based
 *     {@link errorDocument} — which is defined in terms of it. A façade that
 *     synthesises responses locally (an offline read answered with a 503, say)
 *     and never holds an `HttpClientError` decodes through exactly the same
 *     code path as the network transport, and both accept exactly what
 *     `ApiError.toDocument` renders.
 *   - {@link mediaType} builds what the client sends from the same definition
 *     the server's response annotations use, so the `ext` parameter syntax the
 *     client emits is the syntax {@link Middleware.acceptIsAcceptable} accepts.
 *   - {@link isMutatingMethod} is public because it is a correctness detail,
 *     not sugar: `Content-Type` goes on **every** mutating request, including a
 *     bodyless `DELETE`. A façade and a server that both call it cannot
 *     disagree about which requests carry the label.
 *
 * {@link narrowIncluded} narrows a compound document's `included` member to
 * exactly the resources reachable via the include paths the client requested:
 *
 * ```ts skip-type-checking
 * const include = ["author", "comments.author"] as const
 *
 * const document = yield* client.articles.get({
 *   params: { id: Article.Id.make("1") },
 *   query: { include }
 * }).pipe(Client.narrowIncluded(Article, include))
 *
 * document.included
 * //       ^ ReadonlyArray<Person | Comment> — Tag and other unrequested
 * //         resources are excluded from the type
 * ```
 *
 * The narrowing is justified by the spec: when a client supplies `include`,
 * "the server MUST NOT include unrequested resource objects in the `included`
 * section" (https://jsonapi.org/format/1.1/#fetching-includes). The runtime
 * decode still validates against the endpoint's full `included` union, so a
 * non-compliant server fails decoding rather than producing lies.
 *
 * @example
 * ```ts
 * import { Effect, Option, Schema } from "effect"
 * import { FetchHttpClient } from "effect/http"
 * import { HttpApi } from "effect/http-api"
 * import { Client, Endpoint, Group, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString }
 * })
 * const Api = HttpApi.make("blog").add(Group.make(Article, Endpoint.get(Article)))
 *
 * // A client that negotiates with this package's own middleware, and a failure
 * // path that reads the error document the server sent.
 * const program = Effect.gen(function* () {
 *   const client = yield* Client.make(Api, { baseUrl: "https://example.com" })
 *   return yield* client.articles.get({ params: { id: Article.Id.make("1") }, query: {} })
 * }).pipe(
 *   Effect.catch((cause) =>
 *     Effect.gen(function* () {
 *       const document = yield* Client.errorDocument(cause)
 *       return Option.match(document, {
 *         onNone: () => "Request failed",
 *         onSome: Client.errorMessage
 *       })
 *     })
 *   ),
 *   Effect.provide(FetchHttpClient.layer)
 * )
 *
 * console.log(typeof program.pipe) // the program is built, not run
 * ```
 *
 * @since 0.1.0
 */
import { flow } from "effect/Function";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Record from "effect/Record";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  Headers,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
  UrlParams,
} from "effect/http";
import type { HttpMethod } from "effect/http";
import type { HttpApi, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { HttpApiClient, HttpApiEndpoint } from "effect/http-api";
import type { JsonApiObject, Wire } from "./Document.js";
import { ErrorDocument as ErrorDocumentSchema, ErrorObject } from "./Document.js";
import type { Pair } from "./internal/canonical.js";
import { serialise, withPagePairs } from "./internal/canonical.js";
import { acceptPreferring, baseMediaType, MEDIA_TYPE, mediaTypeWith } from "./internal/media.js";
import { HEADER } from "./internal/methodOverride.js";
import type * as Extension from "./Extension.js";
import { declaredExtensions } from "./internal/appliedExtensions.js";
import type { NegotiationOptions as ServerNegotiationOptions } from "./Middleware.js";
import * as Relationship from "./Relationship.js";
import type {
  Any,
  IncludedFor,
  IncludePath,
  IncludePathsTo,
  RelationshipName,
  Target,
} from "./Resource.js";
import { relationships } from "./Resource.js";
import { parse } from "./internal/json.js";
import { noting, Unfinished, type Waiting, waitingFor } from "./internal/awaiting.js";
import { Accepts, type Asynchronous } from "./internal/jobs.js";

/**
 * The minimal shape of a compound document value.
 *
 * @since 0.1.0
 * @category models
 */
export interface AnyDocument {
  readonly included?: ReadonlyArray<unknown>;
}

/**
 * A document with its `included` member narrowed to the given resources'
 * decoded types.
 *
 * @since 0.1.0
 * @category type-level
 */
export type NarrowedDocument<Doc, Included extends Any> = Omit<Doc, "included"> & {
  readonly included?: ReadonlyArray<Included["Type"]>;
};

/**
 * Narrows a response document's `included` member to the resources reachable
 * via the requested include paths.
 *
 * Dual API:
 * - data-last (pipe an `Effect` producing a document)
 * - data-first (narrow a document value directly)
 *
 * This is a type-level operation with no runtime cost.
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { Client, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString }
 * })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString },
 *   relationships: {
 *     author: Relationship.one(() => Person),
 *     comments: Relationship.many(() => Comment)
 *   }
 * })
 *
 * // `client` is a derived `HttpApiClient` for an api containing the articles group
 * type Client = {
 *   readonly articles: {
 *     readonly get: (request: {
 *       readonly params: { readonly id: string }
 *       readonly query: { readonly include?: ReadonlyArray<Resource.IncludePath<typeof Article>> }
 *     }) => Effect.Effect<ReturnType<typeof Article.document>["Type"]>
 *   }
 * }
 *
 * const getArticle = (client: Client) => {
 *   const include = ["author", "comments.author"] as const
 *   return client.articles
 *     .get({ params: { id: "1" }, query: { include } })
 *     .pipe(Client.narrowIncluded(Article, include))
 *   //   ^ Effect of a document whose `included` is narrowed to the requested
 *   //     resources — unrequested types are excluded from the type.
 * }
 * ```
 *
 * @since 0.1.0
 * @category combinators
 */
export function narrowIncluded<
  Res extends Any,
  const Paths extends ReadonlyArray<IncludePath<Res>>,
>(
  resource: Res,
  include: Paths,
): <Doc extends AnyDocument, E, Req>(
  effect: Effect.Effect<Doc, E, Req>,
) => Effect.Effect<NarrowedDocument<Doc, IncludedFor<Res, Paths>>, E, Req>;
export function narrowIncluded<
  Res extends Any,
  const Paths extends ReadonlyArray<IncludePath<Res>>,
  Doc extends AnyDocument,
>(resource: Res, include: Paths, document: Doc): NarrowedDocument<Doc, IncludedFor<Res, Paths>>;
export function narrowIncluded(...args: ReadonlyArray<unknown>) {
  return args.length >= 3
    ? // data-first: the document itself
      args[2]
    : // data-last: an identity function over the effect
      <Doc extends AnyDocument, E, Req>(effect: Effect.Effect<Doc, E, Req>) => effect;
}

// ---------------------------------------------------------------------------
// Content negotiation (JSON:API §5), client side
// ---------------------------------------------------------------------------

/**
 * Options for the client-side negotiation helpers.
 *
 * The server's `Middleware.NegotiationOptions`, with an extension given as its
 * `Extension.make` value too. The two sides have to agree: an `ext` URI the client
 * advertises must be one the server supports, or the server answers 415 / 406.
 * Pass the same value to {@link make} and `Middleware.layerWith`.
 *
 * @since 0.15.0
 * @category models
 */
export interface NegotiationOptions extends Omit<ServerNegotiationOptions, "extensions"> {
  /**
   * The extensions every request applies, each an `Extension.make` value or a
   * URI. A client built from an api already names, per endpoint, the
   * extensions whose members the endpoint declares; list here what it can't
   * read off them, such as `Atomic.EXTENSION_URI`.
   */
  readonly extensions?: ReadonlyArray<string | Extension.Any>;
}

const extensionUris = (options?: NegotiationOptions): ReadonlyArray<string> =>
  (options?.extensions ?? []).map((extension) =>
    Predicate.isString(extension) ? extension : extension.uri,
  );

// The extensions the endpoint being called declares the members of, which its
// request names beside the client's own.
const CallExtensions = Context.Reference<ReadonlyArray<string>>(
  "effect-jsonapi/Client/CallExtensions",
  { defaultValue: () => [] },
);

/**
 * The JSON:API media type this client speaks: the bare
 * `application/vnd.api+json`, or the media type carrying an `ext` parameter
 * listing the extension URIs in use.
 *
 * Built from the same definition the server's response annotations use, so the
 * syntax the client emits (one space-separated, double-quoted URI list) is
 * exactly the syntax `Middleware.acceptIsAcceptable` and
 * `Middleware.contentTypeIsAcceptable` parse. Reach for it directly when
 * something other than an `HttpClient` needs the header value — a façade
 * labelling the responses it synthesises, for instance, so its documents are
 * indistinguishable from the server's.
 *
 * This is the media type as a *header value*. To annotate a hand-rolled
 * endpoint's schema with it, reach for `MediaType.asJsonApi` instead.
 *
 * @example
 * ```ts
 * import { Atomic, Client, MEDIA_TYPE } from "@thomasfosterau/effect-jsonapi"
 *
 * console.log(Client.mediaType() === MEDIA_TYPE) // true
 * console.log(Client.mediaType({ extensions: [Atomic.EXTENSION_URI] }))
 * // application/vnd.api+json;ext="https://jsonapi.org/ext/atomic"
 * ```
 *
 * @since 0.15.0
 * @category constructors
 */
export const mediaType = (options?: NegotiationOptions): string =>
  mediaTypeWith(extensionUris(options));

const MUTATING_METHODS: HashSet.HashSet<string> = HashSet.make("POST", "PATCH", "PUT", "DELETE");

/**
 * Whether a request method mutates state, and therefore carries a
 * `Content-Type` under JSON:API §5: `POST`, `PATCH`, `PUT` and `DELETE`.
 *
 * Public because it is a correctness detail, not sugar. `DELETE` is the case
 * independent implementations get inconsistently right: it usually carries no
 * body, so there is nothing to label — but the spec's negotiation rules are
 * about the *request*, not its payload, and a server that requires the label
 * will reject a `DELETE` that omits it. Calling this from both a façade and a
 * server is what stops the two disagreeing.
 *
 * The comparison is case-insensitive, so a raw `Request.method` string works
 * as well as a typed `HttpMethod`.
 *
 * @example
 * ```ts
 * import { Client } from "@thomasfosterau/effect-jsonapi"
 *
 * console.log(Client.isMutatingMethod("GET")) // false
 * console.log(Client.isMutatingMethod("DELETE")) // true — bodyless, still labelled
 * console.log(Client.isMutatingMethod("patch")) // true — case-insensitive
 * ```
 *
 * @since 0.15.0
 * @category guards
 */
export const isMutatingMethod = (method: string): boolean =>
  HashSet.has(MUTATING_METHODS, method.toUpperCase());

// A `Content-Type` the transform may relabel: an absent one, one already at the
// JSON:API media type (possibly with different `ext` parameters), or the
// `application/json` that `HttpApiClient` stamps by default. Anything else —
// `multipart/form-data` on an upload endpoint, say — is a deliberate choice
// about the representation, not a mislabelled JSON:API body, and is left alone:
// only the label changes, never the bytes, and never the meaning.
const isRelabellable = (header: Option.Option<string>): boolean =>
  Option.match(header, {
    onNone: () => true,
    onSome: (header) => {
      if (header === "") return true;
      const base = baseMediaType(header);
      return base === MEDIA_TYPE || base === "application/json";
    },
  });

/**
 * Stamps the JSON:API negotiation headers on one request, with the given
 * extensions: `Accept` on every request, and `Content-Type` on every
 * {@link isMutatingMethod mutating} one.
 *
 * {@link jsonApiHeaders} is this with no extensions.
 *
 * @example
 * ```ts
 * import { HttpClientRequest } from "effect/http"
 * import { Atomic, Client } from "@thomasfosterau/effect-jsonapi"
 *
 * const stamp = Client.jsonApiHeadersWith({ extensions: [Atomic.EXTENSION_URI] })
 * const request = stamp(HttpClientRequest.post("/operations"))
 *
 * console.log(request.headers["accept"])
 * // application/vnd.api+json;ext="https://jsonapi.org/ext/atomic"
 * ```
 *
 * @since 0.15.0
 * @category combinators
 */
export const jsonApiHeadersWith = (
  options?: NegotiationOptions,
): ((request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.HttpClientRequest) => {
  const type = mediaType(options);
  return stamping(type, type);
};

const stamping =
  (type: string, accept: string) =>
  (request: HttpClientRequest.HttpClientRequest): HttpClientRequest.HttpClientRequest => {
    const accepted = HttpClientRequest.setHeader(request, "accept", accept);
    if (!isMutatingMethod(accepted.method)) return accepted;
    return isRelabellable(Headers.get(accepted.headers, "content-type"))
      ? HttpClientRequest.setHeader(accepted, "content-type", type)
      : accepted;
  };

/**
 * Stamps the JSON:API negotiation headers on one request: `Accept` on every
 * request, and `Content-Type` on every {@link isMutatingMethod mutating} one —
 * including a bodyless `DELETE`, which otherwise carries nothing to negotiate
 * on.
 *
 * Only the label changes: the body bytes are untouched, and a request that
 * already declares a genuinely different representation (`multipart/form-data`
 * on an upload endpoint) keeps its `Content-Type`. The default
 * `application/json` an `HttpApiClient` stamps is relabelled, since that is the
 * same bytes under the wrong name.
 *
 * Use {@link jsonApiHeadersWith} when the api uses JSON:API extensions,
 * {@link transform} to apply this to a whole `HttpClient`, and {@link make} to
 * get a derived client with it already applied.
 *
 * @example
 * ```ts
 * import { HttpClientRequest } from "effect/http"
 * import { Client } from "@thomasfosterau/effect-jsonapi"
 *
 * const read = Client.jsonApiHeaders(HttpClientRequest.get("/articles/1"))
 * console.log(read.headers["accept"]) // application/vnd.api+json
 * console.log(read.headers["content-type"]) // undefined — nothing to label
 *
 * // A bodyless DELETE is still labelled.
 * const remove = Client.jsonApiHeaders(HttpClientRequest.delete("/articles/1"))
 * console.log(remove.headers["content-type"]) // application/vnd.api+json
 * ```
 *
 * @since 0.15.0
 * @category combinators
 */
export const jsonApiHeaders: (
  request: HttpClientRequest.HttpClientRequest,
) => HttpClientRequest.HttpClientRequest = jsonApiHeadersWith();

/**
 * Applies {@link jsonApiHeadersWith} to every request an `HttpClient` sends.
 *
 * {@link transform} is this with no extensions.
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { HttpClient } from "effect/http"
 * import { Atomic, Client } from "@thomasfosterau/effect-jsonapi"
 *
 * const program = Effect.gen(function* () {
 *   const client = Client.transformWith({ extensions: [Atomic.EXTENSION_URI] })(
 *     yield* HttpClient.HttpClient
 *   )
 *   return yield* client.post("https://example.com/operations")
 * })
 *
 * console.log(typeof program.pipe) // the program is built, not run
 * ```
 *
 * @since 0.15.0
 * @category combinators
 */
export const transformWith = (
  options?: NegotiationOptions,
): (<E, Res>(client: HttpClient.HttpClient.With<E, Res>) => HttpClient.HttpClient.With<E, Res>) => {
  const own = extensionUris(options);
  const headers = jsonApiHeadersWith(options);
  return (client) =>
    HttpClient.mapRequestEffect(client, (request) =>
      Effect.map(Effect.service(CallExtensions), (called) =>
        Array.isReadonlyArrayEmpty(called)
          ? headers(request)
          : stamping(mediaTypeWith([...own, ...called]), acceptPreferring(called, own))(request),
      ),
    );
};

/**
 * Applies {@link jsonApiHeaders} to every request an `HttpClient` sends: the
 * transform that makes an arbitrary client able to talk to a server built from
 * this package.
 *
 * Reach for it when you are assembling the client yourself — a custom
 * transport, or `HttpApiClient.makeWith` over an `HttpClient` you already
 * hold. {@link make} is this pre-applied to a client derived from an
 * `HttpApi`.
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { HttpClient } from "effect/http"
 * import { Client } from "@thomasfosterau/effect-jsonapi"
 *
 * const program = Effect.gen(function* () {
 *   const client = Client.transform(yield* HttpClient.HttpClient)
 *   return yield* client.get("https://example.com/articles/1")
 * })
 *
 * console.log(typeof program.pipe) // the program is built, not run
 * ```
 *
 * @since 0.15.0
 * @category combinators
 */
export const transform: <E, Res>(
  client: HttpClient.HttpClient.With<E, Res>,
) => HttpClient.HttpClient.With<E, Res> = transformWith();

/**
 * Options for {@link make}: the negotiation options, plus the options
 * `HttpApiClient.make` itself takes.
 *
 * @since 0.15.0
 * @category models
 */
export interface MakeOptions extends NegotiationOptions {
  /** The base URL every request is resolved against. */
  readonly baseUrl?: URL | string;
  /**
   * A further transformation of the underlying `HttpClient` — authentication
   * headers, retries, tracing. It is applied *after* the JSON:API negotiation
   * transform, so it can override the headers if it needs to.
   */
  readonly transformClient?: (client: HttpClient.HttpClient) => HttpClient.HttpClient;
  /** A transformation of each endpoint's response effect. */
  readonly transformResponse?: (
    effect: Effect.Effect<unknown, unknown, unknown>,
  ) => Effect.Effect<unknown, unknown, unknown>;
  /**
   * Fail every call the server answered with an error response as a decoded
   * {@link ErrorResponse} — its status, a readable message and the JSON:API
   * error document when the body carried one — instead of the raw
   * `HttpClientError` ({@link failWithErrorResponse}, applied before
   * `transformResponse`). Transport faults carrying no response pass through
   * unchanged.
   *
   * Given as the literal `true`, the client's error type names
   * {@link ErrorResponse}, so `Effect.catchTag("ErrorResponse", …)`
   * type-checks (since 0.27.0).
   *
   * @since 0.16.0
   */
  readonly decodeErrors?: boolean;
  /**
   * Send a `PATCH` as a `POST` carrying `X-HTTP-Method-Override: PATCH`, for a
   * server or proxy that refuses the method — the client's half of the
   * [jsonapi.org recommendation](https://jsonapi.org/recommendations/#supporting-clients-lacking-patch),
   * whose server half is `Middleware.layerMethodOverride`. Only `PATCH` is
   * rewritten, and no other request changes.
   *
   * @since 0.30.0
   */
  readonly methodOverride?: boolean;
  /**
   * Cache validated GET/HEAD responses by URL, sending `If-None-Match` and
   * replaying the cached response when the server answers 304. Successful
   * mutations invalidate the cache. Off by default.
   *
   * @since 0.33.0
   */
  readonly conditional?: boolean;
}

/**
 * The options {@link makeWith}, {@link group} and {@link endpoint} share with
 * {@link make}: everything but `transformClient`, since they take the
 * `HttpClient` itself.
 *
 * @since 0.27.0
 * @category models
 */
export interface WithOptions extends Omit<MakeOptions, "transformClient"> {}

/**
 * The error {@link MakeOptions.decodeErrors} adds to a client's calls:
 * {@link ErrorResponse} when it is the literal `true`.
 *
 * @since 0.27.0
 * @category type-level
 */
export type DecodedErrors<Options> = Options extends { readonly decodeErrors: true }
  ? ErrorResponse
  : never;

// `transformResponse`, after `decodeErrors`' `failWithErrorResponse`.
const responseTransform = (options?: WithOptions): MakeOptions["transformResponse"] => {
  const transformResponse = options?.transformResponse;
  if (options?.decodeErrors !== true) return transformResponse;
  return transformResponse === undefined
    ? failWithErrorResponse
    : flow(failWithErrorResponse, transformResponse);
};

// The client's half of the override: a `PATCH` travels as a `POST` naming the
// method it means, which is the request a server with
// `Middleware.layerMethodOverride` routes back to the `PATCH` endpoint.
const sentAsPost = (
  request: HttpClientRequest.HttpClientRequest,
): HttpClientRequest.HttpClientRequest =>
  request.method === "PATCH"
    ? HttpClientRequest.setHeader(HttpClientRequest.setMethod(request, "POST"), HEADER, "PATCH")
    : request;

interface CacheEntry {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly etag: string;
}

const cacheKey = (request: HttpClientRequest.HttpClientRequest, baseUrl?: URL | string): string => {
  const resolved =
    baseUrl !== undefined && !URL.canParse(request.url)
      ? HttpClientRequest.prependUrl(request, baseUrl.toString())
      : request;
  const url = Option.getOrElse(
    HttpClientRequest.toUrl(resolved),
    () => `${resolved.url}?${UrlParams.toString(resolved.urlParams)}`,
  );
  return `${request.method} ${url}`;
};

const cachedResponse = (
  response: HttpClientResponse.HttpClientResponse,
  entry: CacheEntry,
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    response.request,
    new Response(entry.body, { status: entry.status, headers: entry.headers }),
  );

const conditionalClient = <E, R>(
  client: HttpClient.HttpClient.With<E, R>,
  baseUrl?: URL | string,
): HttpClient.HttpClient.With<E, R> => {
  const cache = Ref.makeUnsafe(HashMap.empty<string, CacheEntry>());
  const requested = HttpClient.mapRequestEffect(client, (request) => {
    if (request.method !== "GET" && request.method !== "HEAD") return Effect.succeed(request);
    if (request.headers["if-none-match"] !== undefined) return Effect.succeed(request);
    return Effect.map(Ref.get(cache), (entries) =>
      Option.match(HashMap.get(entries, cacheKey(request, baseUrl)), {
        onNone: () => request,
        onSome: (entry) => HttpClientRequest.setHeader(request, "if-none-match", entry.etag),
      }),
    );
  });
  return HttpClient.transform(requested, (effect, request) =>
    Effect.flatMap(effect, (response) => {
      const key = cacheKey(request, baseUrl);
      if (request.method === "GET" || request.method === "HEAD") {
        if (response.status === 304) {
          return Effect.map(Ref.get(cache), (entries) =>
            Option.match(HashMap.get(entries, key), {
              onNone: () => response,
              onSome: (entry) =>
                request.headers["if-none-match"] === undefined ||
                request.headers["if-none-match"] === entry.etag
                  ? cachedResponse(response, entry)
                  : response,
            }),
          );
        }
        const etag = response.headers["etag"];
        if (response.status === 200 && etag !== undefined) {
          return Effect.flatMap(Effect.option(response.text), (text) =>
            Option.match(text, {
              onNone: () => Effect.succeed(response),
              onSome: (body) => {
                const entry: CacheEntry = {
                  status: response.status,
                  headers: { ...response.headers },
                  body,
                  etag,
                };
                return Effect.flatMap(Ref.get(cache), (entries) =>
                  Effect.as(
                    Ref.set(cache, HashMap.set(entries, key, entry)),
                    cachedResponse(response, entry),
                  ),
                );
              },
            }),
          );
        }
        if (response.status === 200) {
          return Effect.flatMap(Ref.get(cache), (entries) =>
            Effect.as(Ref.set(cache, HashMap.remove(entries, key)), response),
          );
        }
        return Effect.succeed(response);
      }
      return response.status >= 200 && response.status < 300
        ? Effect.as(Ref.set(cache, HashMap.empty()), response)
        : Effect.succeed(response);
    }),
  );
};

const documentValidators = new WeakMap<object, string>();
const acceptedWork = new WeakMap<object, Waiting<unknown, unknown>>();

type EndpointFunction<E = unknown, R = unknown> = (request?: {
  readonly responseMode?: string;
}) => Effect.Effect<unknown, E, R>;

const isDecodedAndResponse = <A>(
  result: A,
): result is A & readonly [unknown, HttpClientResponse.HttpClientResponse] =>
  globalThis.Array.isArray(result) && Predicate.hasProperty(result[1], HttpClientResponse.TypeId);

// What the client keeps of an answer beside the value it decoded: a
// conditional client the document's `ETag`, and any client how to wait for
// the job behind a 202.
const wrapEndpoint = <E, R>(
  call: EndpointFunction<E, R>,
  conditional: boolean,
  accepts: Option.Option<Asynchronous>,
): EndpointFunction<E, R> => {
  if (!conditional && Option.isNone(accepts)) return call;
  return (request) => {
    if (request?.responseMode === "response-only") return call(request);
    const mode = request?.responseMode;
    return Effect.map(call({ ...request, responseMode: "decoded-and-response" }), (result) => {
      if (!isDecodedAndResponse(result)) return result;
      const [value, response] = result;
      const etag = response.headers["etag"];
      if (
        conditional &&
        etag !== undefined &&
        (Predicate.isObject(value) || Predicate.isFunction(value))
      ) {
        documentValidators.set(value, etag);
      }
      if (Option.isSome(accepts) && isAccepted(value)) {
        Option.map(waitingFor(accepts.value, value, response), (waiting) =>
          acceptedWork.set(value, waiting),
        );
      }
      return mode === "decoded-and-response" ? result : value;
    });
  };
};

// A call that names the extensions its endpoint declares the members of.
const negotiating = <E, R>(
  call: EndpointFunction<E, R>,
  declared?: Declared,
): EndpointFunction<E, R> => {
  const uris =
    declared !== undefined && isDeclaredEndpoint(declared)
      ? declaredExtensions(declared).map(({ uri }) => uri)
      : [];
  return Array.isReadonlyArrayEmpty(uris)
    ? call
    : (request) => Effect.provideService(call(request), CallExtensions, uris);
};

const Accepted = Schema.Struct({
  body: Schema.Unknown,
  headers: Schema.Struct({ "content-location": Schema.String }),
});
const isAccepted = Schema.is(Accepted);

const isEndpoint = <A>(value: A): value is A & EndpointFunction => Predicate.isFunction(value);

// The endpoint declarations a client's members are made from, laid out as the
// client is: an api's, a group's, or one endpoint's own.
type Declared = HttpApiEndpoint.Top | { readonly [name: string]: Declared };

const isDeclaredEndpoint = (declared: Declared): declared is HttpApiEndpoint.Top =>
  HttpApiEndpoint.isHttpApiEndpoint(declared);

function declaredIn<ApiId extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  path?: readonly [group: string, endpoint?: string],
): Option.Option<Declared>;
// Erased: an api's groups and endpoints are read by name alone.
function declaredIn(
  api: HttpApi.Top,
  path?: readonly [group: string, endpoint?: string],
): Option.Option<Declared> {
  const groups: Record.ReadonlyRecord<string, HttpApiGroup.Top> = api.groups;
  if (path === undefined) {
    return Option.some(
      Record.fromEntries(
        Array.flatMap(Record.toEntries(groups), ([name, { endpoints, topLevel }]) =>
          topLevel ? membersOf(endpoints) : [[name, endpoints] as const],
        ),
      ),
    );
  }
  const [group, endpoint] = path;
  return Option.flatMap(Record.get(groups, group), ({ endpoints }): Option.Option<Declared> =>
    endpoint === undefined ? Option.some(endpoints) : Record.get(endpoints, endpoint),
  );
}

const membersOf = (
  endpoints: Record.ReadonlyRecord<string, HttpApiEndpoint.Top>,
): ReadonlyArray<readonly [string, Declared]> => Record.toEntries(endpoints);

const acceptsOf = (declared?: Declared): Option.Option<Asynchronous> =>
  declared !== undefined && isDeclaredEndpoint(declared)
    ? Context.getOption(declared.annotations, Accepts)
    : Option.none();

function wrapMembers<A>(client: A, conditional: boolean, declared?: Declared): A;
// Erased: every endpoint is wrapped in one of its own type.
function wrapMembers<A>(client: A, conditional: boolean, declared?: Declared) {
  if (isEndpoint(client)) {
    return negotiating(wrapEndpoint(client, conditional, acceptsOf(declared)), declared);
  }
  return Predicate.isObject(client)
    ? Record.map(client, (member, name) =>
        wrapMembers(
          member,
          conditional,
          declared === undefined || isDeclaredEndpoint(declared) ? undefined : declared[name],
        ),
      )
    : client;
}

const remembering = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  declared: Option.Option<Declared>,
  options?: WithOptions,
): Effect.Effect<A, E, R> =>
  Effect.map(effect, (client) =>
    wrapMembers(client, options?.conditional === true, Option.getOrUndefined(declared)),
  );

class MissingDocumentValidator extends Schema.TaggedError<
  MissingDocumentValidator,
  { readonly brand: unique symbol }
>()("Client.MissingDocumentValidator", { message: Schema.String }) {}

/**
 * The `If-Match` header for a document returned by a client built with
 * `conditional: true`. The client associates the decoded document with its
 * response's `ETag` without adding members to the JSON:API document. A `void`
 * read result is accepted because a conditional endpoint declares 304 in its
 * success union; it carries no validator and throws here.
 *
 * @example
 * ```ts skip-type-checking
 * const document = yield* client.articles.get({ params, query: {} })
 * yield* client.articles.update({ params, payload, headers: Client.ifMatch(document) })
 * ```
 *
 * @since 0.33.0
 * @category utils
 */
export const ifMatch = (document: WeakKey | void) => {
  const etag = Predicate.isObjectKeyword(document) ? documentValidators.get(document) : undefined;
  if (etag === undefined) {
    throw new MissingDocumentValidator({
      message:
        "Client.ifMatch: no ETag is associated with this document; fetch it with a client built using conditional: true",
    });
  }
  return { "if-match": etag };
};

// The JSON:API negotiation, then redirects: a family's address answers 308
// to the member's (`Handlers.redirect`), and following it makes the hop
// transparent on any transport.
const negotiated = <E, R>(
  client: HttpClient.HttpClient.With<E, R>,
  options?: WithOptions,
): HttpClient.HttpClient.With<E, R> => {
  const negotiated = HttpClient.followRedirects(
    transformWith(options)(
      options?.methodOverride === true ? HttpClient.mapRequest(client, sentAsPost) : client,
    ),
  );
  return options?.conditional === true
    ? conditionalClient(negotiated, options?.baseUrl)
    : negotiated;
};

/**
 * Derives a typed client for a JSON:API `HttpApi` that can talk to a server
 * built from the same api — `HttpApiClient.make` with {@link transform}
 * already applied.
 *
 * This is the entry point most consumers want. A plain `HttpApiClient.make`
 * client sends no `Accept` header and leaves a bodyless `DELETE` unlabelled,
 * so every client of an api defined with this package otherwise has to supply
 * the same `transformClient` by hand. Here it is the default. A call to an
 * endpoint that carries an `Extension.make` extension's members names the
 * extension in `ext`; an api using any other extension needs `extensions`,
 * the same value the server's `Middleware.layerWith` is given.
 *
 * The `Accept` header goes on *every* request the client makes, so derive a
 * separate client for any non-JSON:API groups an api may also carry.
 *
 * It follows redirects, up to ten hops: a read at a `Resource.family`'s
 * address that the server answers with a 308 to the member's own
 * (`Handlers.redirect`) resolves to the member's document, decoded as the
 * family endpoint's. `fetch` follows them itself; any other transport needs
 * this.
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { FetchHttpClient } from "effect/http"
 * import { HttpApi } from "effect/http-api"
 * import { Client, Endpoint, Group, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString }
 * })
 * const Api = HttpApi.make("blog").add(
 *   Group.make(Article, Endpoint.get(Article), Endpoint.delete(Article))
 * )
 *
 * const program = Effect.gen(function* () {
 *   const client = yield* Client.make(Api, { baseUrl: "https://example.com" })
 *   // Accept on the read, Accept *and* Content-Type on the bodyless delete.
 *   yield* client.articles.get({ params: { id: Article.Id.make("1") }, query: {} })
 *   return yield* client.articles.delete({ params: { id: Article.Id.make("1") } })
 * }).pipe(Effect.provide(FetchHttpClient.layer))
 *
 * console.log(typeof program.pipe) // the program is built, not run
 * ```
 *
 * @since 0.15.0
 * @category constructors
 */
export const make = <
  ApiId extends string,
  Groups extends HttpApiGroup.Constraint,
  const Options extends MakeOptions = MakeOptions,
>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  options?: Options,
): Effect.Effect<
  HttpApiClient.Client<Groups, DecodedErrors<Options>>,
  never,
  HttpClient.HttpClient | HttpApiGroup.MiddlewareClient<Groups>
> =>
  // `decodeErrors` re-fails every error response as an `ErrorResponse`,
  // the error the client type then names.
  remembering(
    HttpApiClient.make(api, {
      baseUrl: options?.baseUrl,
      transformResponse: responseTransform(options),
      transformClient: (client) => {
        const negotiatedClient = negotiated(client, options);
        return noting(
          options?.transformClient === undefined
            ? negotiatedClient
            : options.transformClient(negotiatedClient),
        );
      },
    }),
    declaredIn(api),
    options,
  );

/**
 * {@link make} over an `HttpClient` you pass, as `HttpApiClient.makeWith`:
 * the client's own error and requirements reach every method. The JSON:API
 * negotiation and redirects are applied to it.
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { FetchHttpClient, HttpClient } from "effect/http"
 * import { HttpApi } from "effect/http-api"
 * import { Client, Endpoint, Group, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.String } })
 * const Api = HttpApi.make("blog").add(Group.make(Article, Endpoint.get(Article)))
 *
 * const program = Effect.gen(function* () {
 *   const client = yield* Client.makeWith(Api, {
 *     httpClient: (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk),
 *     baseUrl: "https://example.com",
 *     decodeErrors: true
 *   })
 *   return yield* client.articles
 *     .get({ params: { id: Article.Id.make("1") }, query: {} })
 *     .pipe(Effect.catchTag("ErrorResponse", (error) => Effect.succeed(error.status)))
 * }).pipe(Effect.provide(FetchHttpClient.layer))
 *
 * console.log(typeof program.pipe) // the program is built, not run
 * ```
 *
 * @since 0.27.0
 * @category constructors
 */
export const makeWith = <
  ApiId extends string,
  Groups extends HttpApiGroup.Constraint,
  E,
  R,
  const Options extends WithOptions = WithOptions,
>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  options: Options & { readonly httpClient: HttpClient.HttpClient.With<E, R> },
): Effect.Effect<
  HttpApiClient.Client<
    Groups,
    Exclude<E, HttpClientError.HttpClientError> | DecodedErrors<Options>,
    R
  >,
  never,
  HttpApiGroup.MiddlewareClient<Groups>
> =>
  remembering(
    HttpApiClient.makeWith(api, {
      httpClient: noting(negotiated(options.httpClient, options)),
      baseUrl: options.baseUrl,
      transformResponse: responseTransform(options),
    }),
    declaredIn(api),
    options,
  );

/**
 * The client of one group of an api, as `HttpApiClient.group`, with
 * {@link make}'s JSON:API negotiation applied to the `HttpClient` you pass.
 *
 * @since 0.27.0
 * @category constructors
 */
export const group = <
  ApiId extends string,
  Groups extends HttpApiGroup.Constraint,
  const GroupIdentifier extends HttpApiGroup.Identifier<Groups>,
  E,
  R,
  const Options extends WithOptions = WithOptions,
>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  options: Options & {
    readonly group: GroupIdentifier;
    readonly httpClient: HttpClient.HttpClient.With<E, R>;
  },
): Effect.Effect<
  HttpApiClient.Client.Group<
    HttpApiGroup.WithIdentifier<Groups, GroupIdentifier>,
    E | DecodedErrors<Options>,
    R
  >,
  never,
  HttpApiGroup.MiddlewareClient<HttpApiGroup.WithIdentifier<Groups, GroupIdentifier>>
> =>
  remembering(
    HttpApiClient.group(api, {
      group: options.group,
      httpClient: noting(negotiated(options.httpClient, options)),
      baseUrl: options.baseUrl,
      transformResponse: responseTransform(options),
    }),
    declaredIn(api, [options.group]),
    options,
  );

/**
 * The client method of one endpoint, as `HttpApiClient.endpoint`, with
 * {@link make}'s JSON:API negotiation applied to the `HttpClient` you pass.
 *
 * @since 0.27.0
 * @category constructors
 */
export const endpoint = <
  ApiId extends string,
  Groups extends HttpApiGroup.Constraint,
  const GroupIdentifier extends HttpApiGroup.Identifier<Groups>,
  const EndpointIdentifier extends HttpApiGroup.EndpointsWithIdentifier<
    Groups,
    GroupIdentifier
  >["identifier"],
  E,
  R,
  const Options extends WithOptions = WithOptions,
>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  options: Options & {
    readonly group: GroupIdentifier;
    readonly endpoint: EndpointIdentifier;
    readonly httpClient: HttpClient.HttpClient.With<E, R>;
  },
): Effect.Effect<
  HttpApiClient.Client.Method<
    EndpointOf<Groups, GroupIdentifier, EndpointIdentifier>,
    E | DecodedErrors<Options>,
    R
  >,
  never,
  HttpApiEndpoint.MiddlewareClient<EndpointOf<Groups, GroupIdentifier, EndpointIdentifier>>
> =>
  remembering(
    HttpApiClient.endpoint(api, {
      group: options.group,
      endpoint: options.endpoint,
      httpClient: noting(negotiated(options.httpClient, options)),
      baseUrl: options.baseUrl,
      transformResponse: responseTransform(options),
    }),
    declaredIn(api, [options.group, options.endpoint]),
    options,
  );

// The endpoint one group and endpoint identifier name.
type EndpointOf<
  Groups extends HttpApiGroup.Constraint,
  GroupIdentifier extends HttpApiGroup.Identifier<Groups>,
  EndpointIdentifier extends HttpApiGroup.EndpointsWithIdentifier<
    Groups,
    GroupIdentifier
  >["identifier"],
> = Extract<
  HttpApiEndpoint.WithIdentifier<
    HttpApiGroup.EndpointsWithIdentifier<Groups, GroupIdentifier>,
    EndpointIdentifier
  >,
  HttpApiEndpoint.ConstraintRequest
>;

/**
 * A typed URL builder mirroring the client's layout, as
 * `HttpApiClient.urlBuilder`, for code that builds links rather than calls.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert"
 * import { Schema } from "effect"
 * import { HttpApi } from "effect/http-api"
 * import { Client, Endpoint, Group, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.String } })
 * const Api = HttpApi.make("blog").add(Group.make(Article, Endpoint.get(Article)))
 *
 * const url = Client.urlBuilder(Api, { baseUrl: "https://example.com" })
 * strictEqual(
 *   url.articles.get({ params: { id: Article.Id.make("1") }, query: {} }),
 *   "https://example.com/articles/1"
 * )
 * ```
 *
 * @since 0.27.0
 * @category constructors
 */
export const urlBuilder: typeof HttpApiClient.urlBuilder = HttpApiClient.urlBuilder;

// ---------------------------------------------------------------------------
// Error documents
// ---------------------------------------------------------------------------

const WireDocument = ErrorDocumentSchema(ErrorObject);

/**
 * A decoded JSON:API error document — the shape every `ApiError` encodes to,
 * and the shape {@link decodeErrorDocument} produces.
 *
 * Built from `Document.ErrorDocument` / `Document.ErrorObject` rather than
 * `ApiError.WireDocument`: the two are the same schema, but the document
 * schemas carry no `HttpApi` binding, so decoding a body never depends on the
 * HTTP tier. The decoded value is what `ApiError.toDocument` renders.
 *
 * @since 0.15.0
 * @category models
 */
export type ErrorDocument = typeof WireDocument.Type;

const decodeWireDocument = Schema.decodeUnknownOption(WireDocument);

/**
 * Best-effort decode of a response body into a JSON:API error document.
 *
 * **Never throws, and never fails.** A body that is not a conformant error
 * document — HTML from a proxy, a truncated payload, an opaque 502 from a load
 * balancer, an empty body, `null`, a document whose `errors` array is missing
 * or empty — decodes to `Option.none()`, and the caller falls back to a
 * status-only message. That matters because this runs *inside* an error path:
 * a decoder that threw would replace the server's error with its own.
 *
 * Accepts the raw body text (parsed as JSON here), an already-parsed JSON
 * value or an {@link ErrorDocument} already in hand (what
 * `ApiError.toDocument` renders), so it is reachable **off the response
 * path**: a façade that
 * synthesises responses locally and never holds an `HttpClientError` calls this
 * directly, decoding through exactly the same seam the network transport uses.
 * That is what makes a façade-served error and a network-served error for the
 * same URL indistinguishable to the client, rather than leaving it to two
 * implementations to agree. {@link errorDocument} is this same function reached
 * from a failed call.
 *
 * @example
 * ```ts
 * import { Option } from "effect"
 * import { ApiError, Client } from "@thomasfosterau/effect-jsonapi"
 *
 * // What the server sends, and what a façade renders locally, are one shape.
 * const rendered = ApiError.toDocument(new ApiError.Conflict({ detail: "Title taken" }))
 * const decoded = Client.decodeErrorDocument(JSON.stringify(rendered))
 * console.log(Option.isSome(decoded)) // true
 *
 * // A proxy's HTML, a truncated body, an empty one: no document, no throw.
 * console.log(Option.isNone(Client.decodeErrorDocument("<html>502 Bad Gateway</html>"))) // true
 * console.log(Option.isNone(Client.decodeErrorDocument('{"errors":[{"stat'))) // true
 * console.log(Option.isNone(Client.decodeErrorDocument(""))) // true
 * ```
 *
 * @since 0.15.0
 * @category constructors
 */
export const decodeErrorDocument = (
  body: string | Schema.Json | ErrorDocument,
): Option.Option<ErrorDocument> =>
  // A body that isn't JSON at all, or a decoder that threw on a hostile
  // value, lifts to `None`: there is no document here, and this is an error
  // path already.
  Option.flatten(
    Option.liftThrowable(() => decodeWireDocument(Predicate.isString(body) ? parse(body) : body))(),
  );

/**
 * Best-effort decode of the error document carried by a failed HTTP call.
 *
 * Reads the response body off an `HttpClientError` and hands it to
 * {@link decodeErrorDocument}, so the network path and the façade path share
 * one notion of what an error document is. Everything else — a transport
 * failure with no response at all, a cause that isn't an `HttpClientError`, a
 * body that has already been consumed — yields `Option.none()`. It never fails
 * and never throws.
 *
 * @example
 * ```ts
 * import { Effect, Option } from "effect"
 * import { Client } from "@thomasfosterau/effect-jsonapi"
 *
 * // In a catch: `cause` is whatever the call failed with.
 * const describe = (cause: unknown) =>
 *   Effect.map(Client.errorDocument(cause), (document) =>
 *     Option.match(document, {
 *       onNone: () => "Request could not be completed",
 *       onSome: Client.errorMessage
 *     })
 *   )
 *
 * // A failure that carries no response degrades, rather than throwing.
 * console.log(Effect.runSync(describe(new Error("offline"))))
 * // Request could not be completed
 * ```
 *
 * @since 0.15.0
 * @category constructors
 */
export const errorDocument = (cause: unknown): Effect.Effect<Option.Option<ErrorDocument>> => {
  const response = HttpClientError.isHttpClientError(cause) ? cause.response : undefined;
  if (response === undefined) return Effect.succeedNone;
  return response.text.pipe(
    // The body may be unreadable (already consumed, a broken stream): that is
    // still "no document", never a second failure on top of the first.
    Effect.matchCause({
      onFailure: () => Option.none<ErrorDocument>(),
      onSuccess: decodeErrorDocument,
    }),
  );
};

/**
 * The default message {@link errorMessage} falls back to when an error
 * document carries neither a `detail` nor a `title`.
 *
 * @since 0.15.0
 * @category constants
 */
export const DEFAULT_ERROR_MESSAGE = "Request could not be completed";

/**
 * The first human-readable message in an error document: the first error
 * object's `detail`, else its `title`, else {@link DEFAULT_ERROR_MESSAGE}.
 *
 * The spec's own ordering — `detail` is specific to this occurrence, `title` is
 * constant across occurrences — so the most informative message available wins.
 *
 * @example
 * ```ts
 * import { Client } from "@thomasfosterau/effect-jsonapi"
 *
 * console.log(
 *   Client.errorMessage({
 *     errors: [{ status: "404", title: "Not Found", detail: "Article 1 not found" }]
 *   })
 * ) // Article 1 not found
 *
 * console.log(Client.errorMessage({ errors: [{ status: "404", title: "Not Found" }] }))
 * // Not Found
 *
 * console.log(Client.errorMessage({ errors: [{ status: "503" }] }))
 * // Request could not be completed
 * ```
 *
 * @since 0.15.0
 * @category accessors
 */
export const errorMessage = (document: ErrorDocument): string => {
  return Option.match(Array.head(document.errors), {
    onNone: () => DEFAULT_ERROR_MESSAGE,
    onSome: (first) => first.detail ?? first.title ?? DEFAULT_ERROR_MESSAGE,
  });
};

// ---------------------------------------------------------------------------
// Error responses
// ---------------------------------------------------------------------------

/**
 * A call the server answered with an error response, decoded: the HTTP
 * status, a readable message (the document's first `detail` / `title`, or
 * `Request failed (<status>)` when the body carried no document) and the
 * JSON:API error document when there was one.
 *
 * The client-side counterpart of `ServerErrors.JsonapiError`, and the shape
 * an application's SSR boundary and form actions match on.
 *
 * @since 0.16.0
 * @category errors
 */
export class ErrorResponse extends Schema.TaggedError<
  ErrorResponse,
  { readonly brand: unique symbol }
>()("ErrorResponse", {
  status: Schema.Int,
  message: Schema.String,
  document: Schema.Option(WireDocument),
}) {}

/**
 * Whether a value is an {@link ErrorResponse}.
 *
 * @since 0.16.0
 * @category guards
 */
export const isErrorResponse = (input: unknown): input is ErrorResponse =>
  input instanceof ErrorResponse;

/**
 * The {@link ErrorResponse} behind a failed call, when the failure is an
 * `HttpClientError` carrying a response: its status, and its body decoded
 * through {@link errorDocument}. `none` for anything else — a transport
 * fault, a decode failure, a value that is no `HttpClientError` at all — so
 * a defect keeps its original cause.
 *
 * @example
 * ```ts
 * import { Effect, Option } from "effect"
 * import { Client } from "@thomasfosterau/effect-jsonapi"
 *
 * // a transport fault carries no response, so there is no error response to read
 * console.log(Effect.runSync(Client.toErrorResponse(new Error("connection reset"))))
 * // → { _id: "Option", _tag: "None" }
 * ```
 *
 * @since 0.16.0
 * @category errors
 */
export const toErrorResponse = (cause: unknown): Effect.Effect<Option.Option<ErrorResponse>> => {
  if (!HttpClientError.isHttpClientError(cause) || cause.response === undefined) {
    return Effect.succeedNone;
  }
  const status = cause.response.status;
  return errorDocument(cause).pipe(
    Effect.map((document) =>
      Option.some(
        new ErrorResponse({
          status,
          message: Option.match(document, {
            onNone: () => `Request failed (${status})`,
            onSome: errorMessage,
          }),
          document,
        }),
      ),
    ),
  );
};

/**
 * Re-fails a call the server answered with an error response as its decoded
 * {@link ErrorResponse}; every other failure passes through unchanged. What
 * {@link make}'s `decodeErrors` applies to every endpoint.
 *
 * @since 0.16.0
 * @category combinators
 */
export const failWithErrorResponse = <A, E, Res>(
  effect: Effect.Effect<A, E, Res>,
): Effect.Effect<A, E | ErrorResponse, Res> =>
  Effect.catch(effect, (cause) =>
    toErrorResponse(cause).pipe(
      Effect.flatMap((response): Effect.Effect<never, E | ErrorResponse> =>
        Option.match(response, {
          onNone: () => Effect.fail(cause),
          onSome: (decoded) => Effect.fail(decoded),
        }),
      ),
    ),
  );

// ---------------------------------------------------------------------------
// awaitCompletion — a creation accepted for later
// ---------------------------------------------------------------------------

/**
 * The 202 a create declared `async` can answer with, as the client reads it:
 * the job's document as `body`, and its URL in the `content-location` header.
 *
 * @since 0.34.0
 * @category models
 */
export interface AcceptedWork<Job = unknown> extends HttpApiSchema.withHeaders<
  Job,
  { readonly "content-location": string }
> {}

/**
 * The job's document in a create's result: the body of its 202.
 *
 * @since 0.34.0
 * @category type-level
 */
export type JobOf<A> =
  Extract<A, AcceptedWork> extends infer Accepted
    ? Accepted extends AcceptedWork<infer Job>
      ? Job
      : never
    : never;

/**
 * The job ended with `status: "failed"`: the work will not complete. `job` is
 * the job's document as the client last read it.
 *
 * @since 0.34.0
 * @category errors
 */
export class JobFailed extends Schema.TaggedError<JobFailed, { readonly brand: unique symbol }>()(
  "Client.JobFailed",
  { location: Schema.String, job: Schema.Unknown },
) {
  override get message() {
    return `The job at ${this.location} failed`;
  }
}

/**
 * The schedule given to {@link awaitCompletion} ended before the job did. The
 * job is still running as far as the client knows: `location` is where to ask
 * again, and `job` its document as last read.
 *
 * @since 0.34.0
 * @category errors
 */
export class CompletionTimeout extends Schema.TaggedError<
  CompletionTimeout,
  { readonly brand: unique symbol }
>()("Client.CompletionTimeout", { location: Schema.String, job: Schema.Unknown }) {
  override get message() {
    return `The job at ${this.location} did not finish in the time allowed`;
  }
}

class UntrackedJob extends Schema.TaggedError<UntrackedJob, { readonly brand: unique symbol }>()(
  "Client.UntrackedJob",
  { message: Schema.String },
) {}

/**
 * Options of {@link awaitCompletion}.
 *
 * @since 0.34.0
 * @category models
 */
export interface AwaitCompletionOptions<E = never, R = never> {
  /**
   * When to ask the job again, and when to give up. A `Retry-After` longer
   * than the schedule's own delay is waited out instead. Bound it, with
   * `Schedule.upTo` or `Schedule.recurs`: one that never ends waits forever.
   */
  readonly schedule: Schedule.Schedule<unknown, unknown, E, R>;
}

/**
 * Runs a create declared `async` and waits for the resource it creates. A
 * 201 is returned as it is. After a 202, the client asks the job at its
 * `Content-Location` on `schedule`, waiting at least as long as each
 * `Retry-After` says, until the job redirects (303) to the created resource,
 * whose document it decodes as the create's own 201.
 *
 * It fails with {@link JobFailed} when the job's `status` is `failed`, with
 * {@link CompletionTimeout} when `schedule` ends first, and with an
 * `HttpClientError` when the job can't be read; retry that on the
 * `HttpClient` if it may be transient. The job is asked through the client
 * the create used, with the create's own request headers, unless it is on
 * another origin. Browsers hide `Content-Location` from a cross-origin
 * client unless the server lists it in `Access-Control-Expose-Headers`.
 *
 * The create has to come from one of this module's clients ({@link make} and
 * the others) and return its plain result: with a `responseMode` there is
 * nothing to wait on.
 *
 * @example
 * ```ts
 * import { Effect, Schedule, Schema } from "effect"
 * import { FetchHttpClient } from "effect/http"
 * import { HttpApi } from "effect/http-api"
 * import { Client, Endpoint, Group, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Report = Resource.make("reports", { attributes: { title: Schema.String } })
 * const ExportJob = Resource.job("export-jobs")
 * const Api = HttpApi.make("reporting").add(
 *   Group.make(Report, Endpoint.create(Report, { async: ExportJob }), Endpoint.get(Report)),
 *   Group.make(ExportJob, Endpoint.get(ExportJob, { completion: Report }))
 * )
 *
 * const program = Effect.gen(function* () {
 *   const client = yield* Client.make(Api, { baseUrl: "https://example.com" })
 *   const report = yield* Client.awaitCompletion(
 *     client.reports.create({
 *       payload: { data: { type: "reports", attributes: { title: "Q3" } } }
 *     }),
 *     { schedule: Schedule.exponential("500 millis").pipe(Schedule.upTo({ duration: "2 minutes" })) }
 *   )
 *   return report.data.attributes.title
 * }).pipe(
 *   Effect.catchTag("Client.CompletionTimeout", ({ location }) =>
 *     Effect.succeed(`still running: ${location}`)
 *   ),
 *   Effect.provide(FetchHttpClient.layer)
 * )
 *
 * console.log(typeof program.pipe) // the program is built, not run
 * ```
 *
 * @since 0.34.0
 * @category combinators
 */
export function awaitCompletion<A, E, R, SE = never, SR = never>(
  create: Effect.Effect<A, E, R>,
  options: AwaitCompletionOptions<SE, SR>,
): Effect.Effect<
  Exclude<A, AcceptedWork>,
  | E
  | SE
  | HttpClientError.HttpClientError
  | Schema.SchemaError
  | (JobFailed & { readonly job: JobOf<A> })
  | (CompletionTimeout & { readonly job: JobOf<A> }),
  R | SR
>;
export function awaitCompletion<A, E, R, SE, SR>(
  create: Effect.Effect<A, E, R>,
  options: AwaitCompletionOptions<SE, SR>,
) {
  return Effect.flatMap(create, (result) =>
    Option.match(Option.liftPredicate(isAccepted)(result), {
      onNone: () => Effect.succeed(result),
      onSome: (accepted) =>
        Option.match(waitingOn(create, accepted), {
          onNone: () =>
            Effect.die(
              new UntrackedJob({
                message:
                  "Client.awaitCompletion: this 202 did not come from a client built with Client.make, makeWith, group or endpoint",
              }),
            ),
          onSome: (waiting) => finished(waiting, options.schedule),
        }),
    }),
  );
}

function waitingOn<A, E, R>(
  create: Effect.Effect<A, E, R>,
  accepted: typeof Accepted.Type,
): Option.Option<Waiting<E, R>>;
// The job is asked through the client `create` came from, so what that needs
// and fails with is among what `create` does.
function waitingOn(
  _create: Effect.Effect<unknown, unknown, unknown>,
  accepted: typeof Accepted.Type,
): Option.Option<Waiting<unknown, unknown>> {
  return Option.fromUndefinedOr(acceptedWork.get(accepted));
}

const isUnfinished = Schema.is(Unfinished);

// Asks the job on `schedule` until it finishes. The 202 is the first answer,
// so the schedule's first delay comes before the first request.
const finished = <E, R, SE, SR>(
  { accepted, ask, location }: Waiting<E, R>,
  schedule: Schedule.Schedule<unknown, unknown, SE, SR>,
) =>
  Effect.gen(function* () {
    const first = yield* Ref.make(true);
    const attempt = Effect.flatMap(Ref.getAndSet(first, false), (isFirst) =>
      isFirst ? accepted : ask,
    ).pipe(
      Effect.mapError((error) =>
        isUnfinished(error) && error.failed ? new JobFailed({ location, job: error.job }) : error,
      ),
    );
    const paced = Schedule.modifyDelay(schedule, ({ duration, input }) =>
      Effect.succeed(isUnfinished(input) ? Duration.max(duration, input.retryAfter) : duration),
    );
    return yield* Effect.retry(attempt, { schedule: paced, while: isUnfinished }).pipe(
      Effect.mapError((error) =>
        isUnfinished(error) ? new CompletionTimeout({ location, job: error.job }) : error,
      ),
    );
  });

// ---------------------------------------------------------------------------
// Documents as the client reads them
// ---------------------------------------------------------------------------

/**
 * One member of a compound document's `included` array as the client reads
 * it — a resource of some type resolved by an `?include=` walk, typed
 * structurally because the type varies per include path.
 *
 * @since 0.16.0
 * @category models
 */
export interface IncludedResource {
  readonly type: string;
  readonly id: string;
  readonly attributes?: Record.ReadonlyRecord<string, unknown>;
  readonly relationships?: Record.ReadonlyRecord<string, unknown>;
  readonly links?: Record.ReadonlyRecord<string, unknown>;
  readonly meta?: Record.ReadonlyRecord<string, unknown>;
}

/**
 * The top-level `meta` and `links` members as the client reads them: open
 * records, since the document schema declares them so.
 *
 * @since 0.16.0
 * @category models
 */
export interface DocumentMembers {
  readonly meta?: Record.ReadonlyRecord<string, unknown>;
  readonly links?: Record.ReadonlyRecord<string, unknown>;
  readonly jsonapi?: JsonApiObject;
}

/**
 * A single-resource document for `Res` as the client reads it — the wire form
 * (`Document.Wire`: string links), `included` narrowed to `Included` when
 * the endpoint's include targets are a known union.
 *
 * @since 0.16.0
 * @category models
 */
export interface ResourceDocument<Res, Included = IncludedResource> extends DocumentMembers {
  readonly data: Wire<Res>;
  readonly included?: ReadonlyArray<Included>;
}

/**
 * A collection document for `Res` as the client reads it.
 *
 * @since 0.16.0
 * @category models
 */
export interface CollectionDocument<Res, Included = IncludedResource> extends DocumentMembers {
  readonly data: ReadonlyArray<Wire<Res>>;
  readonly included?: ReadonlyArray<Included>;
}

/**
 * `meta.totalCount` off a collection document (or its `meta` member) — the
 * unpaged count of rows matching the request that a server's collection
 * assembler reports. `0` when absent or not a number.
 *
 * @example
 * ```ts
 * import { Client } from "@thomasfosterau/effect-jsonapi"
 *
 * console.log(Client.readTotalCount({ data: [], meta: { totalCount: 42 } }), Client.readTotalCount({ data: [] }))
 * // → 42 0
 * ```
 *
 * @since 0.16.0
 * @category accessors
 */
export const readTotalCount = (
  source?: { readonly meta?: Record.ReadonlyRecord<string, unknown> } & Record.ReadonlyRecord<
    string,
    unknown
  >,
): number => {
  const totalCount = source?.meta?.["totalCount"];
  return Predicate.isNumber(totalCount) ? totalCount : 0;
};

/**
 * Whether an offset-paginated window has a next page, from the real unpaged
 * `totalCount` a list read reports alongside its window. Correct at the
 * boundary a `data.length === limit` heuristic gets wrong: a collection whose
 * size is an exact multiple of `limit` reports `offset + limit === totalCount`
 * here rather than advertising a next page that renders empty.
 *
 * @example
 * ```ts
 * import { Client } from "@thomasfosterau/effect-jsonapi"
 *
 * console.log(Client.hasNextPage(0, 10, 25), Client.hasNextPage(20, 10, 25), Client.hasNextPage(10, 10, 20))
 * // → true false false
 * ```
 *
 * @since 0.16.0
 * @category accessors
 */
export const hasNextPage = (offset: number, limit: number, totalCount: number): boolean =>
  offset + limit < totalCount;

// ---------------------------------------------------------------------------
// Walking a paginated collection
// ---------------------------------------------------------------------------

/**
 * The part of an `HttpApiEndpoint` {@link pages} reads: its query schema,
 * which decodes the `links.next` href's parameters into the next call's
 * query. Any endpoint in the api is one, e.g. `Endpoint.list(Article, …)`
 * or `Api.groups.articles.endpoints.list`.
 *
 * @since 0.24.0
 * @category models
 */
export type PagedEndpoint<Query extends Schema.Top> = Pick<
  HttpApiEndpoint.HttpApiEndpoint<string, HttpMethod.HttpMethod, string, never, Query>,
  "~Query" | "query"
>;

/**
 * Options of {@link pages} and {@link items}.
 *
 * @since 0.24.0
 * @category models
 */
export interface PagesOptions {
  /**
   * The most pages fetched, the first included. Without it the stream follows
   * `links.next` for as long as the server sends one.
   */
  readonly maxPages?: number;
}

// A link is a string or a link object (`{ href, … }`); `null` or absent ends the walk.
const nextHref = (document: PagedDocument): Option.Option<string> => {
  const next = document.links?.["next"];
  if (Predicate.isString(next)) return Option.some(next);
  return Predicate.hasProperty(next, "href") && Predicate.isString(next.href)
    ? Option.some(next.href)
    : Option.none();
};

/**
 * The part of a collection document {@link pages} reads: its top-level
 * `links`, whose `next` member is the next page's href.
 *
 * @since 0.24.0
 * @category models
 */
export interface PagedDocument {
  readonly links?: Record.ReadonlyRecord<string, unknown>;
}

/**
 * Every page of a paginated collection, as a `Stream` of the endpoint's
 * documents: `request` is called with `query` for the first page, then with
 * the query of each response's `links.next` until a response has none.
 *
 * Whatever pagination the server uses — `page[offset]`, `page[number]`, an
 * opaque `page[cursor]` — the next href is the server's own, so the walk
 * needs no page arithmetic. Its parameters are decoded through the
 * endpoint's query schema and passed to the same typed call, so each page is
 * decoded by the endpoint's success schema with its `included` intact, and a
 * client made with `decodeErrors` fails the stream with the
 * {@link ErrorResponse} of the page that failed. A `links.next` whose query
 * the endpoint can't decode fails it with the `SchemaError`.
 *
 * Pages are fetched one at a time, as the stream is pulled, so `Stream.take`
 * or {@link PagesOptions.maxPages} stops the requests too.
 *
 * @example
 * ```ts
 * import { Effect, Schema, Stream } from "effect"
 * import { FetchHttpClient } from "effect/http"
 * import { HttpApi } from "effect/http-api"
 * import { Client, Endpoint, Group, Query, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString }
 * })
 * const list = Endpoint.list(Article, { page: Query.Page.Offset })
 * const Api = HttpApi.make("blog").add(Group.make(Article, list))
 *
 * const titles = Effect.gen(function* () {
 *   const client = yield* Client.make(Api, { baseUrl: "https://example.com" })
 *   const articles = Client.items(
 *     list,
 *     (query) => client.articles.list({ query }),
 *     { page: { limit: 50 } },
 *     { maxPages: 20 }
 *   )
 *   return yield* Stream.runCollect(Stream.map(articles, (article) => article.attributes.title))
 * }).pipe(Effect.provide(FetchHttpClient.layer))
 *
 * console.log(typeof titles.pipe) // the program is built, not run
 * ```
 *
 * @since 0.24.0
 * @category constructors
 */
export function pages<Query extends Schema.Top, Doc extends PagedDocument, E, R>(
  endpoint: PagedEndpoint<Query>,
  request: (query: Query["Type"]) => Effect.Effect<Doc, E, R>,
  query: Query["Type"],
  options?: PagesOptions,
): Stream.Stream<Doc, E | Schema.SchemaError, R | Query["DecodingServices"]>;
// Typed over what the query's schema decodes to and needs, not the schema.
export function pages<A, RD, Doc extends PagedDocument, E, R>(
  endpoint: {
    readonly query: Schema.UndefinedOr<
      Schema.Schema<Schema.Codec<A, unknown, RD, unknown>>
    >["Type"];
  },
  request: (query: A) => Effect.Effect<Doc, E, R>,
  query: A,
  options?: PagesOptions,
): Stream.Stream<Doc, E | Schema.SchemaError, R | RD> {
  const schema = endpoint.query;
  const decodeNext = (href: string) =>
    schema === undefined
      ? Effect.succeedNone
      : Effect.asSome(
          Schema.decodeEffect(schema)(
            UrlParams.toReadonlyRecord(
              UrlParams.fromInput(new URL(href, "http://next.invalid").searchParams),
            ),
          ),
        );
  const walk = Stream.paginate(query, (current: A) =>
    Effect.flatMap(request(current), (document) =>
      Option.match(nextHref(document), {
        onNone: () => Effect.succeed([[document], Option.none<A>()] as const),
        onSome: (href) => Effect.map(decodeNext(href), (next) => [[document], next] as const),
      }),
    ),
  );
  return options?.maxPages === undefined ? walk : Stream.take(walk, options.maxPages);
}

/**
 * The resources of every page of a paginated collection, in order: {@link pages}
 * with each document's `data` flattened. Reach for {@link pages} instead when
 * the pages' `included`, `meta` or `links` matter.
 *
 * @since 0.24.0
 * @category constructors
 */
export const items = <
  Query extends Schema.Top,
  Doc extends PagedDocument & { readonly data: ReadonlyArray<unknown> },
  E,
  R,
>(
  endpoint: PagedEndpoint<Query>,
  request: (query: Query["Type"]) => Effect.Effect<Doc, E, R>,
  query: Query["Type"],
  options?: PagesOptions,
): Stream.Stream<Doc["data"][number], E | Schema.SchemaError, R | Query["DecodingServices"]> =>
  Stream.flattenIterable(
    Stream.map(pages(endpoint, request, query, options), (document) => document.data),
  );

// ---------------------------------------------------------------------------
// Call-site inputs
// ---------------------------------------------------------------------------

/**
 * Loose call-site input for a wrapper: every field optional, so a page
 * passes only what it has. A value that may be `undefined` is left out with
 * {@link stripUndefined} (`decode(Client.stripUndefined({ limit, q }))`).
 * {@link decodeInput} decodes through the schema, so required fields and
 * bounds are still enforced.
 *
 * @since 0.16.0
 * @category models
 */
export type LooseInput<T> = { readonly [K in keyof T]?: T[K] };

/**
 * Drops explicitly-`undefined` members, so an absent key and a key set to
 * `undefined` decode alike — the way to build a {@link LooseInput} from
 * values a page may not have.
 *
 * @since 0.16.0
 * @category utils
 */
export function stripUndefined<T extends object>(
  input: T,
): { readonly [K in keyof T]: Exclude<T[K], undefined> };
// Erased over the input's keys; the overload names them.
export function stripUndefined(
  input: Record.ReadonlyRecord<string, unknown>,
): Record.ReadonlyRecord<string, unknown> {
  return Record.fromEntries(Record.toEntries(input).filter(([, value]) => value !== undefined));
}

/**
 * A decoder for a loose call-site input: strips `undefined` members, then
 * decodes through `schema` — the flat list input with its decoding defaults,
 * a command input, an id.
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { Client } from "@thomasfosterau/effect-jsonapi"
 * import { FlatQuery } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * const ListPeople = FlatQuery.listInput({ maxLimit: 100 }, { q: Schema.optionalKey(Schema.String) })
 * const decode = Client.decodeInput(ListPeople)
 * // A page's search term, which it may not have.
 * const search = (q?: string) => decode(Client.stripUndefined({ limit: 5, q }))
 * console.log(Effect.runSync(search()))
 * // → { offset: 0, limit: 5 }
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export const decodeInput =
  <A, I, R>(schema: Schema.Codec<A, I, R, unknown>) =>
  (input: LooseInput<I>): Effect.Effect<A, Schema.SchemaError, R> =>
    Schema.decodeUnknownEffect(schema)(stripUndefined<object>(input));

// ---------------------------------------------------------------------------
// Hydrating `included`
// ---------------------------------------------------------------------------

/**
 * A document's `included` member indexed by `(type, id)` — the key a
 * relationship ref is matched on. Build it once per document and resolve
 * each arm through it, so a resource with five relationships is five lookups
 * per ref rather than five scans of the whole set.
 *
 * @since 0.16.0
 * @category models
 */
export type IncludedIndex = HashMap.HashMap<string, IncludedResource>;

const refKey = (ref: { readonly type: string; readonly id: string }): string =>
  `${ref.type}:${ref.id}`;

/**
 * Indexes a document's `included` member for ref lookup; an absent member
 * indexes to nothing.
 *
 * @since 0.16.0
 * @category constructors
 */
export const indexIncluded = (included?: ReadonlyArray<IncludedResource>): IncludedIndex =>
  HashMap.fromIterable(
    Array.map(included ?? [], (resource) => [refKey(resource), resource] as const),
  );

/**
 * The minimum shape a resource value exposes for its linkage to be read: a
 * decoded resource's `relationships` member, structurally.
 *
 * @since 0.16.0
 * @category models
 */
export interface LinkedResource {
  readonly relationships?: Record.ReadonlyRecord<string, unknown>;
}

const isRef = Schema.is(Schema.Struct({ type: Schema.String, id: Schema.String }));

/** The refs one relationship key carries: `[]` for absent, `null` or empty linkage. */
const refsOf = (
  resource: LinkedResource,
  key: string,
): ReadonlyArray<{ readonly type: string; readonly id: string }> => {
  const linkage = resource.relationships?.[key];
  if (!Predicate.isObject(linkage)) return [];
  const data = linkage["data"];
  if (!Predicate.isObjectOrArray(data)) return [];
  return Array.filter(Array.ensure<unknown>(data), isRef);
};

const lookup = (
  refs: ReadonlyArray<{ readonly type: string; readonly id: string }>,
  index: IncludedIndex,
): ReadonlyArray<IncludedResource> =>
  refs.flatMap((ref) => {
    return Array.fromOption(HashMap.get(index, refKey(ref)));
  });

/**
 * What {@link related} resolves a relationship to: the target's decoded value
 * as an `Option` for a to-one relationship, an array for a to-many.
 *
 * @since 0.16.0
 * @category type-level
 */
export type Related<Res extends Any, K> =
  Res["relationships"][K & keyof Res["relationships"]] extends Relationship.ToOne<Any>
    ? Option.Option<Target<Res, K>["Type"]>
    : ReadonlyArray<Target<Res, K>["Type"]>;

/**
 * The resource definition at the **end** of a dotted include path — what
 * {@link walk} resolves to. (`IncludedFor` is the union of every hop, which
 * is what a document's `included` carries; this is the last hop alone.)
 *
 * @since 0.16.0
 * @category type-level
 */
export type PathTarget<Res extends Any, Path> = Path extends `${infer Head}.${infer Rest}`
  ? PathTarget<Target<Res, Head>, Rest>
  : Target<Res, Path>;

/**
 * Resolves one relationship of a resource value through the document's
 * `included` index, typed by the resource definition: an `Option` of the
 * target for a to-one relationship, an array in linkage order for a to-many.
 * A ref that didn't resolve — a target the include walk didn't hoist, or one
 * the viewer may not see — is `none` / skipped, never a failure.
 *
 * @example
 * ```ts
 * import { Option, Schema } from "effect"
 * import { Client, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", { attributes: { name: Schema.NonEmptyString } })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person), reviewers: Relationship.many(() => Person) }
 * })
 * const document = {
 *   data: {
 *     type: "articles", id: "1", attributes: { title: "Hi" },
 *     relationships: { author: { data: { type: "people", id: "9" } }, reviewers: { data: [{ type: "people", id: "2" }] } }
 *   },
 *   included: [{ type: "people", id: "9", attributes: { name: "Ada" } }]
 * }
 * const index = Client.indexIncluded(document.included)
 * const author = Client.related(Article, document.data, "author", index)
 * console.log(Option.map(author, (person) => person.attributes.name))
 * // → { _id: "Option", _tag: "Some", value: "Ada" }
 * console.log(Client.related(Article, document.data, "reviewers", index))
 * // → []
 * ```
 *
 * @since 0.16.0
 * @category accessors
 */
export function related<Res extends Any, const K extends RelationshipName<Res>>(
  resource: Res,
  data: LinkedResource,
  key: K,
  index: IncludedIndex,
): Related<Res, K>;
// Erased: the values in the index are the target's decoded resources, and the
// definition says which type each key resolves to, as `Related` does.
export function related(
  resource: Any,
  data: LinkedResource,
  key: string,
  index: IncludedIndex,
): ReadonlyArray<IncludedResource> | Option.Option<IncludedResource> {
  const resolved = data === undefined ? [] : lookup(refsOf(data, key), index);
  return Option.exists(Record.get(relationships(resource), key), Relationship.isToOne)
    ? Array.head(resolved)
    : resolved;
}

/**
 * Resolves a dotted include path — the two-hop `authors.contributor` shape,
 * where the middle resource is a relator carrying the credit's shape rather
 * than a name — hop by hop through the index, returning the resources at
 * the **end** of the path in linkage order, deduplicated. A hop that doesn't
 * resolve contributes nothing.
 *
 * @since 0.16.0
 * @category accessors
 */
export function walk<Res extends Any, const P extends IncludePathsTo<Res, 3>>(
  resource: Res,
  data: LinkedResource,
  path: P,
  index: IncludedIndex,
): ReadonlyArray<PathTarget<Res, P>["Type"]>;
// Erased: each hop resolves through the index to the decoded resources the
// path's last segment targets, as `PathTarget` names.
export function walk(
  _resource: Any,
  data: LinkedResource,
  path: string,
  index: IncludedIndex,
): ReadonlyArray<LinkedResource> {
  const roots: ReadonlyArray<LinkedResource> = data === undefined ? [] : [data];
  const level = Array.reduce(path.split("."), roots, (parents, segment) => {
    const seen = MutableHashSet.empty<string>();
    return parents.flatMap((parent) =>
      lookup(refsOf(parent, segment), index).filter((found) => {
        const key = refKey(found);
        if (MutableHashSet.has(seen, key)) return false;
        MutableHashSet.add(seen, key);
        return true;
      }),
    );
  });
  return level;
}

/**
 * What {@link hydrate} returns for a document over resource `Res`: the index of
 * its `included` resources, and the `related` and `walk` readers over its
 * primary data.
 *
 * @since 0.20.0
 * @category models
 */
export interface Hydrated<Res extends Any> {
  readonly index: IncludedIndex;
  readonly related: <const K extends RelationshipName<Res>>(key: K) => Related<Res, K>;
  readonly walk: <const P extends IncludePathsTo<Res, 3>>(
    path: P,
  ) => ReadonlyArray<PathTarget<Res, P>["Type"]>;
}

/**
 * The hydrated view of one document: its `included` indexed once, and
 * {@link related} / {@link walk} bound to the resource definition and the
 * index, so a component resolves each arm with a key or a path alone.
 *
 * @example
 * ```ts
 * import { Option, Schema } from "effect"
 * import { Client, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", { attributes: { name: Schema.NonEmptyString } })
 * const Credit = Resource.make("credits", {
 *   attributes: { role: Schema.String },
 *   relationships: { contributor: Relationship.one(() => Person) }
 * })
 * const Book = Resource.make("books", {
 *   attributes: { title: Schema.NonEmptyString },
 *   relationships: { authors: Relationship.many(() => Credit), publisher: Relationship.optional(() => Person) }
 * })
 * const document = {
 *   data: {
 *     type: "books", id: "b1", attributes: { title: "Dune" },
 *     relationships: {
 *       authors: { data: [{ type: "credits", id: "c1" }, { type: "credits", id: "c2" }] },
 *       publisher: { data: null }
 *     }
 *   },
 *   included: [
 *     { type: "credits", id: "c1", attributes: { role: "author" }, relationships: { contributor: { data: { type: "people", id: "p1" } } } },
 *     { type: "credits", id: "c2", attributes: { role: "author" }, relationships: { contributor: { data: { type: "people", id: "p1" } } } },
 *     { type: "people", id: "p1", attributes: { name: "Frank Herbert" } }
 *   ]
 * }
 * const book = Client.hydrate(Book, document)
 * console.log(book.walk("authors.contributor").map((person) => person.attributes.name))
 * // → [ "Frank Herbert" ]
 * console.log(Option.isNone(book.related("publisher")))
 * // → true
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export const hydrate = <Res extends Any>(
  resource: Res,
  document: {
    readonly data: Schema.NullOr<Schema.Schema<LinkedResource>>["Type"];
    readonly included?: ReadonlyArray<IncludedResource>;
  },
): Hydrated<Res> => {
  const index = indexIncluded(document.included);
  // A document whose primary data is `null` links nothing: a resource with
  // no `relationships` member resolves every key and path to nothing.
  const data: LinkedResource = document.data ?? {};
  return {
    index,
    related: (key) => related(resource, data, key, index),
    walk: (path) => walk(resource, data, path, index),
  };
};

// ---------------------------------------------------------------------------
// Page cursors
// ---------------------------------------------------------------------------

/**
 * An offset / limit page position — the `page[offset]` / `page[limit]` pair
 * a list page carries in its own URL and passes through to the api.
 *
 * @since 0.16.0
 * @category models
 */
export interface PageCursor {
  readonly offset: number;
  readonly limit: number;
}

/**
 * Options of {@link readPageCursor} and {@link pageHref}.
 *
 * @since 0.16.0
 * @category models
 */
export interface PageCursorOptions {
  /**
   * The bracket prefix. Defaults to `"page"`; a page holding two
   * independently paginated lists names one prefix per list so their
   * cursors don't collide.
   */
  readonly key?: string;
  /** The limit read when the URL names none, or names one that is malformed. Defaults to `50`. */
  readonly defaultLimit?: number;
  /** The largest limit honoured; a larger one is clamped. Defaults to `100`. */
  readonly maxLimit?: number;
}

const nonNegativeInt = (raw: Option.Option<string>): Option.Option<number> =>
  Option.flatMap(
    Option.filter(raw, (raw) => raw.trim() !== ""),
    (raw) => Option.liftPredicate(Number(raw), (parsed) => Number.isInteger(parsed) && parsed >= 0),
  );

// `URLSearchParams.get` answers `null` for an absent parameter.
const searchParam = (params: URLSearchParams, name: string): Option.Option<string> =>
  Option.fromNullOr(params.get(name));

const searchParamsOf = (source: URL | URLSearchParams | string): URLSearchParams =>
  source instanceof URLSearchParams
    ? source
    : source instanceof URL
      ? source.searchParams
      : new URL(source, "http://cursor.invalid").searchParams;

/**
 * Reads a page cursor off a URL, its search params or a query string:
 * `<key>[offset]` (default `0`) and `<key>[limit]` (default `defaultLimit`),
 * each falling back to its default when absent or malformed rather than
 * failing the page — a mistyped URL should still render a list — and the
 * limit clamped to `[1, maxLimit]`, so a page never hands a user-controlled
 * number onward unbounded.
 *
 * @example
 * ```ts
 * import { Client } from "@thomasfosterau/effect-jsonapi"
 *
 * console.log(Client.readPageCursor(new URL("https://example.test/people?page[offset]=20&page[limit]=10")))
 * // → { offset: 20, limit: 10 }
 * console.log(Client.readPageCursor("?page[limit]=999&page[offset]=-1", { defaultLimit: 24 }))
 * // → { offset: 0, limit: 100 }
 * ```
 *
 * @since 0.16.0
 * @category accessors
 */
export const readPageCursor = (
  source: URL | URLSearchParams | string,
  options?: PageCursorOptions,
): PageCursor => {
  const key = options?.key ?? "page";
  const params = searchParamsOf(source);
  const limit = Option.getOrElse(
    nonNegativeInt(searchParam(params, `${key}[limit]`)),
    () => options?.defaultLimit ?? 50,
  );
  const offset = Option.getOrElse(nonNegativeInt(searchParam(params, `${key}[offset]`)), () => 0);
  return { offset, limit: Math.min(Math.max(limit, 1), options?.maxLimit ?? 100) };
};

/**
 * The href for `cursor` from `base` (a path, optionally with a query string
 * and fragment): the cursor's two parameters replaced, every other parameter
 * preserved. A relative `base` yields a relative href.
 *
 * @example
 * ```ts
 * import { Client } from "@thomasfosterau/effect-jsonapi"
 *
 * console.log(Client.pageHref("/people?filter[q]=ada&page[offset]=0", { offset: 10, limit: 10 }))
 * // → /people?filter[q]=ada&page[offset]=10&page[limit]=10
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export const pageHref = (
  base: string,
  cursor: PageCursor,
  options?: Pick<PageCursorOptions, "key">,
): string => {
  const key = options?.key ?? "page";
  const url = new URL(base, "http://cursor.invalid");
  url.searchParams.set(`${key}[offset]`, String(cursor.offset));
  url.searchParams.set(`${key}[limit]`, String(cursor.limit));
  return `${url.pathname}${url.search}${url.hash}`;
};

/**
 * The page's own query keys, as it has them: a blank value means "not
 * applied" and is left off the link rather than written as an empty key. A
 * filter the page may not have is left out of the record.
 *
 * @since 0.16.0
 * @category models
 */
export type PageFilters = { readonly [key: string]: string };

const appliedFilters = (filters: PageFilters): Array<[string, string]> =>
  Record.toEntries(filters).flatMap(([key, value]): Array<[string, string]> =>
    value === "" ? [] : [[key, value]],
  );

/**
 * An `href(offset)` builder for a public index page: the bare path for the
 * first page (so the canonical URL and the "page 1" link agree) and
 * `?page[offset]=` plus the page's filters beyond it. A filtered list that
 * silently drops its filter on page 2 is not a filtered list.
 *
 * @example
 * ```ts
 * import { Client } from "@thomasfosterau/effect-jsonapi"
 *
 * const href = Client.filteredPageHref("/people", { q: "ada", role: "" })
 * console.log(href(0), href(24))
 * // → /people?q=ada /people?page%5Boffset%5D=24&q=ada
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export const filteredPageHref =
  (path: string, filters: PageFilters = {}, options?: Pick<PageCursorOptions, "key">) =>
  (offset: number): string => {
    const key = options?.key ?? "page";
    const cursor: Array<[string, string]> = offset > 0 ? [[`${key}[offset]`, String(offset)]] : [];
    const query = new URLSearchParams([...cursor, ...appliedFilters(filters)]).toString();
    return query === "" ? path : `${path}?${query}`;
  };

/**
 * An `href(offset)` builder for a page that states the whole window in its
 * URL (`page[limit]` and `page[offset]`, the first page included) plus the
 * page's filters — so an operator can widen it from the address bar.
 *
 * @since 0.16.0
 * @category constructors
 */
export const windowedPageHref =
  (
    path: string,
    limit: number,
    filters: PageFilters = {},
    options?: Pick<PageCursorOptions, "key">,
  ) =>
  (offset: number): string => {
    const key = options?.key ?? "page";
    const cursor: Array<[string, string]> = [
      [`${key}[limit]`, String(limit)],
      [`${key}[offset]`, String(offset)],
    ];
    const query = new URLSearchParams([...cursor, ...appliedFilters(filters)]).toString();
    return `${path}?${query}`;
  };

/**
 * The href for `cursor` carrying the request's **canonical** query — the
 * pairs `Query.canonicalPairs(listQuery)(query)` produced, in the order it
 * produced them (`include`, `fields[*]`, `filter[*]`, `sort`, then the
 * cursor) — with the request's own `page[*]` pairs replaced by `cursor`. The
 * spelling a server's collection links use: two equal queries give one href,
 * whatever the wire spelling they came from, which is what makes the href
 * usable as a cache key.
 *
 * @example
 * ```ts
 * import { Client } from "@thomasfosterau/effect-jsonapi"
 *
 * const pairs = [["include", "birthPlace"], ["filter[q]", "ada"], ["page[offset]", "0"], ["page[limit]", "10"]] as const
 * console.log(Client.canonicalPageHref("/people", pairs, { offset: 10, limit: 10 }))
 * // → /people?include=birthPlace&filter[q]=ada&page[offset]=10&page[limit]=10
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export const canonicalPageHref = (
  path: string,
  query: ReadonlyArray<Pair>,
  cursor: PageCursor,
): string => {
  const pairs = withPagePairs(query, [
    ["page[offset]", String(cursor.offset)],
    ["page[limit]", String(cursor.limit)],
  ]);
  return `${path}?${serialise(pairs)}`;
};

/**
 * One entry in a rendered page window.
 *
 * @since 0.16.0
 * @category models
 */
export type PageWindowItem =
  | {
      readonly kind: "page";
      /** 1-based page number. */
      readonly page: number;
      readonly offset: number;
      readonly current: boolean;
    }
  | { readonly kind: "gap"; readonly after: number };

/**
 * The page-window arithmetic behind a pagination control.
 *
 * @since 0.16.0
 * @category models
 */
export interface PageWindow {
  /** 1-based current page. */
  readonly page: number;
  /** Total pages; at least 1. */
  readonly pageCount: number;
  /** 1-based index of the first row shown, or 0 when there are no rows. */
  readonly from: number;
  /** 1-based index of the last row shown, or 0 when there are no rows. */
  readonly to: number;
  /** The previous page's offset, when there is one. */
  readonly prev: Option.Option<number>;
  /** The next page's offset, when there is one. */
  readonly next: Option.Option<number>;
  /** First page, last page, and `siblings` either side of the current page, with gaps. */
  readonly items: ReadonlyArray<PageWindowItem>;
}

/**
 * The window of page links to render around the current position: the first
 * and last pages always, plus `siblings` pages either side of the current
 * one, with a gap marker wherever the sequence skips. Pure, so the component
 * that renders it is markup only.
 *
 * @example
 * ```ts
 * import { Client } from "@thomasfosterau/effect-jsonapi"
 *
 * const window = Client.pageWindow({ offset: 40, limit: 10 }, 95)
 * console.log(window.page, window.pageCount, window.from, window.to)
 * // → 5 10 41 50
 * console.log(window.items.map((item) => (item.kind === "gap" ? "…" : item.page)))
 * // → [ 1, "…", 4, 5, 6, "…", 10 ]
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export const pageWindow = (cursor: PageCursor, total: number, siblings = 1): PageWindow => {
  const limit = Math.max(1, cursor.limit);
  const offset = Math.max(0, cursor.offset);
  const pageCount = Math.max(1, Math.ceil(Math.max(0, total) / limit));
  const current = Math.min(pageCount, Math.floor(offset / limit) + 1);
  const wanted = Array.dedupe(
    Array.sort(
      [
        1,
        pageCount,
        ...globalThis.Array.from(
          { length: siblings * 2 + 1 },
          (_, index) => current - siblings + index,
        ),
      ].filter((count) => count >= 1 && count <= pageCount),
      Order.Number,
    ),
  );
  const items = wanted.flatMap((count, index): ReadonlyArray<PageWindowItem> => {
    const entry: PageWindowItem = {
      kind: "page",
      page: count,
      offset: (count - 1) * limit,
      current: count === current,
    };
    const previous = index > 0 ? (wanted[index - 1] ?? count) : count;
    return count - previous > 1 ? [{ kind: "gap", after: previous }, entry] : [entry];
  });
  return {
    page: current,
    pageCount,
    from: total > 0 ? (current - 1) * limit + 1 : 0,
    to: total > 0 ? Math.min(total, current * limit) : 0,
    prev: current > 1 ? Option.some((current - 2) * limit) : Option.none(),
    next: current < pageCount ? Option.some(current * limit) : Option.none(),
    items,
  };
};
