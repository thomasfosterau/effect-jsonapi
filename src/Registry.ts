/**
 * The handler registry and router: each resource family contributes one
 * {@link Family} — its group name plus the endpoint-name → handler record —
 * and the router registers every handler with `HttpApiBuilder`, wrapped in
 * `ServerErrors.respond`, refusing at module init any family whose handler
 * names do not exactly match its group's endpoint names.
 *
 * ## Typed at declaration, checked at init
 *
 * Declare a family with `satisfies Registry.FamilyFor<typeof group>`: the
 * success channel of every handler is then checked against its endpoint's
 * `success:` schema — the one channel that silently 500s on encode when a
 * producer drifts from its schema. The request half stays loose (per-endpoint
 * typing lives on the family's operations; the HTTP path re-validates
 * through the endpoint schemas), and completeness — every endpoint has a
 * handler, no handler names a missing endpoint — is {@link checkFamily}'s
 * runtime check, run for every family the moment the router is built.
 *
 * ## The router
 *
 * {@link webHandler} builds the Effect router once (route registration only
 * — no I/O) and exposes a Fetch-shaped handler the host's request lifecycle
 * invokes per request with a fresh per-request service context — the
 * database, the viewer, the bindings. The platform services the builder
 * requires for file responses (`FileSystem`, `Path`, `Etag`, `HttpPlatform`)
 * are provided as no-ops, since a JSON:API never serves a file.
 *
 * @since 0.16.0
 */
import * as R from "effect/Record";
import type * as Context from "effect/Context";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type { HttpServerResponse } from "effect/http";
import { Etag, HttpPlatform, HttpRouter } from "effect/http";
import type { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { HttpApiBuilder } from "effect/http-api";
import * as Middleware from "./Middleware.js";
import * as ServerErrors from "./ServerErrors.js";
import { declarationError } from "./internal/errors.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * One endpoint handler over the decoded request parts, dispatched by name.
 * `R` is the per-request service catalogue the host's runtime builds.
 *
 * @since 0.16.0
 * @category models
 */
export type RawHandler<R = unknown> = (request: never) => Effect.Effect<unknown, unknown, R>;

/**
 * The endpoint names a group declares, as a string union.
 *
 * @since 0.16.0
 * @category type-level
 */
export type EndpointNames<G> =
  HttpApiGroup.Endpoints<G> extends { readonly identifier: infer N extends string } ? N : never;

/**
 * The **decoded** success value the named endpoint declares — `Schema.Type`
 * of its `success:` schema, which is what a handler must return and what the
 * response encoder is handed.
 *
 * @since 0.16.0
 * @category type-level
 */
export type EndpointSuccess<G, N extends string> = HttpApiEndpoint.SuccessWithIdentifier<
  HttpApiGroup.Endpoints<G>,
  N
>;

/**
 * One family's handler record, keyed by its group's endpoint names and
 * checked against each endpoint's success schema. `HttpServerResponse`
 * rides alongside because the builder lets a handler answer a raw response
 * (which is what `ServerErrors.respond` does with a failure).
 *
 * @since 0.16.0
 * @category type-level
 */
export type HandlersFor<G> = {
  readonly [N in EndpointNames<G>]: (
    request: never,
  ) => Effect.Effect<
    EndpointSuccess<G, N> | HttpServerResponse.HttpServerResponse,
    unknown,
    unknown
  >;
};

/**
 * A family checked against its group's endpoint schemas — declare one with
 * `satisfies Registry.FamilyFor<typeof group>`, never with a `: Family`
 * annotation, which erases the group and takes the success channel back to
 * `any`.
 *
 * @since 0.16.0
 * @category models
 */
export interface FamilyFor<G> {
  readonly group: HttpApiGroup.Identifier<G>;
  readonly handlers: HandlersFor<G>;
}

/**
 * A resource family's contribution to the api surface — the erased shape
 * {@link FamilyFor} declarations are collected as, since the list is
 * heterogeneous.
 *
 * @since 0.16.0
 * @category models
 */
export interface Family<R = unknown> {
  /** The `HttpApi` group identifier (`"people"`). */
  readonly group: string;
  /** Endpoint name → handler, matching the group's endpoints exactly. */
  readonly handlers: { readonly [endpoint: string]: RawHandler<R> };
}

/**
 * What the registry reads of an `HttpApi`: its groups' endpoint names.
 *
 * @since 0.16.0
 * @category models
 */
export interface ApiLike {
  readonly groups: {
    readonly [id: string]: { readonly endpoints: R.ReadonlyRecord<string, unknown> };
  };
}

/**
 * A family in the registry names a group the `HttpApi` does not declare.
 *
 * @since 0.16.0
 * @category errors
 */
export class UnknownFamily extends Schema.TaggedError<
  UnknownFamily,
  { readonly brand: unique symbol }
>()("UnknownFamily", {
  group: Schema.String,
  message: Schema.String,
}) {}

/**
 * A family's handler names do not exactly match its group's endpoint names.
 *
 * @since 0.16.0
 * @category errors
 */
export class FamilyMismatch extends Schema.TaggedError<
  FamilyMismatch,
  { readonly brand: unique symbol }
>()("FamilyMismatch", {
  group: Schema.String,
  message: Schema.String,
}) {}

/**
 * An `HttpApi` group that no family registers: the api declares a group the
 * router would never serve, so every request through it fails at build time.
 *
 * @since 0.32.0
 * @category errors
 */
export class MissingFamily extends Schema.TaggedError<
  MissingFamily,
  { readonly brand: unique symbol }
>()("MissingFamily", {
  groups: Schema.Array(Schema.String),
  message: Schema.String,
}) {}

/**
 * Two families name the same group: which one's handlers serve it is
 * whichever the merged layers happen to resolve to first.
 *
 * @since 0.32.0
 * @category errors
 */
export class DuplicateFamily extends Schema.TaggedError<
  DuplicateFamily,
  { readonly brand: unique symbol }
>()("DuplicateFamily", {
  group: Schema.String,
  message: Schema.String,
}) {}

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

/**
 * The module-init drift check: a family whose group is not in the api, or
 * whose handler names don't exactly match its group's endpoint names,
 * throws — before the server can serve a request. Exported so a unit suite
 * can run it over every family without building the router.
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { HttpApi } from "effect/http-api"
 * import { Endpoint, Group, Resource } from "@thomasfosterau/effect-jsonapi"
 * import { Registry } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.NonEmptyString } })
 * const Api = HttpApi.make("blog").add(Group.make(Article, Endpoint.get(Article)))
 *
 * Registry.checkFamily(Api, { group: "articles", handlers: { get: () => Effect.succeed({}) } })
 * try {
 *   Registry.checkFamily(Api, { group: "articles", handlers: {} })
 * } catch (error) {
 *   console.log((error as Registry.FamilyMismatch)._tag)
 * }
 * // → FamilyMismatch
 * ```
 *
 * @since 0.16.0
 * @category utils
 */
export const checkFamily = (api: ApiLike, family: Family): void => {
  const group = api.groups[family.group];
  if (group === undefined) {
    throw new UnknownFamily({
      group: family.group,
      message: `API family "${family.group}" has no group in the HttpApi`,
    });
  }
  const endpointNames = Arr.sort(R.keys(group.endpoints), Order.String);
  const handlerNames = Arr.sort(R.keys(family.handlers), Order.String);
  if (endpointNames.join(",") !== handlerNames.join(",")) {
    throw new FamilyMismatch({
      group: family.group,
      message: `API family "${family.group}" handlers [${handlerNames.join(", ")}] do not match its endpoints [${endpointNames.join(", ")}]`,
    });
  }
};

/**
 * The registry-level drift check, run by {@link layer} before the router is
 * built: every family against the api ({@link checkFamily}), no group named
 * by two families, and every group the api declares registered by some
 * family — so a missing family fails module init, not the first request.
 * Exported so a unit suite can run it without building the router.
 *
 * @since 0.32.0
 * @category utils
 */
export const checkRegistry = (api: ApiLike, families: ReadonlyArray<Family>): void => {
  Arr.forEach(families, (family) => checkFamily(api, family));
  const seen = MutableHashSet.empty<string>();
  Arr.forEach(families, (family) => {
    if (MutableHashSet.has(seen, family.group)) {
      throw new DuplicateFamily({
        group: family.group,
        message: `Registry: two families name the group "${family.group}"`,
      });
    }
    MutableHashSet.add(seen, family.group);
  });
  const missing = Arr.sort(
    R.keys(api.groups).filter((group) => !MutableHashSet.has(seen, group)),
    Order.String,
  );
  if (Arr.isReadonlyArrayNonEmpty(missing)) {
    throw new MissingFamily({
      groups: missing,
      message: `Registry: no family registers the api's group(s) ${missing.map((group) => `"${group}"`).join(", ")}`,
    });
  }
};

/**
 * Resolves the raw handler a `group.endpoint` pair registers; `none` when no
 * family registers it.
 *
 * @since 0.16.0
 * @category utils
 */
export const handlerFor = <R>(
  families: ReadonlyArray<Family<R>>,
  group: string,
  endpoint: string,
): Option.Option<RawHandler<R>> =>
  Option.fromNullishOr(families.find((family) => family.group === group)?.handlers[endpoint]);

// ---------------------------------------------------------------------------
// The router
// ---------------------------------------------------------------------------

/**
 * The platform services `HttpApiBuilder.layer` requires only for file
 * responses, which a JSON:API never produces: a no-op file system, and the
 * path, etag and platform layers over it.
 *
 * @since 0.27.0
 * @category layers
 */
export const layerPlatform: Layer.Layer<
  Etag.Generator | Path.Path | FileSystem.FileSystem | HttpPlatform.HttpPlatform
> = Layer.mergeAll(
  Etag.layer,
  Path.layer,
  FileSystem.layerNoop({}),
  HttpPlatform.layer.pipe(Layer.provide(FileSystem.layerNoop({}))),
);

/**
 * Options of {@link layer} and {@link webHandler}.
 *
 * @since 0.16.0
 * @category models
 */
export interface Options<R> {
  /**
   * The JSON:API middleware layer. Defaults to
   * `Middleware.layerHostNegotiated` — the pairing for a host whose front
   * door runs the `Negotiation` verdict, so the api does not re-negotiate
   * (and reject) a request the host already admitted; its `SchemaErrors`
   * and `CreatedLocation` are live, giving request-validation failures a
   * JSON:API 400 and a create's 201 its `Location` header. Pass
   * `Middleware.layer` for an api that owns its own URLs.
   *
   * The router always provides `Middleware.layerCreatedLocation` beneath this
   * layer, so a set that supplies only `ContentNegotiation` and
   * `SchemaErrors` still serves a create; a `CreatedLocation` in the set
   * takes precedence.
   */
  readonly middleware?: Layer.Layer<Middleware.ContentNegotiation | Middleware.SchemaErrors>;
  /**
   * The boundary every handler is wrapped in. Defaults to
   * `ServerErrors.respond` with no extra arms; pass
   * `(effect) => ServerErrors.respond(effect, { materialise })` to add the
   * application's own.
   */
  readonly respond?: <A, E>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A | HttpServerResponse.HttpServerResponse, never, R>;
}

/**
 * The honest type of one family's group layer: it provides its group service
 * to `HttpApiBuilder.layer`, and its handlers' leftover service requirements
 * surface as the router's per-request `Requires`.
 *
 * @since 0.16.0
 * @category models
 */
export type FamilyLayer<R> = Layer.Layer<
  HttpApiGroup.Service<string, string>,
  never,
  HttpRouter.Request<"Requires", R>
>;

// The api with its identifier and group types erased: the registry folds the
// groups dynamically, so the builder's per-endpoint inference does not apply.
function erase<ApiId extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<ApiId, Groups>,
): HttpApi.Top;
function erase(api: HttpApi.Constraint): HttpApi.Constraint {
  return api;
}

// The request an erased group's builder hands every handler.
type ErasedRequest = Parameters<HttpApiEndpoint.Handler<HttpApiEndpoint.Top, never, never>>[0];

// One handler of an erased group, wrapped in the boundary.
type ErasedHandler<R> = (request: ErasedRequest) => Effect.Effect<unknown, never, R>;

// A family's handler, as the builder calls it.
function routed<R>(
  handler: RawHandler<R>,
): (request: ErasedRequest) => Effect.Effect<unknown, unknown, R>;
// Erased: `checkFamily` matched every handler name to an endpoint of the group,
// and the builder hands each handler only requests decoded by the endpoint
// registered under its own name, the request it was declared over.
function routed<R>(handler: RawHandler<R>): RawHandler<R> {
  return handler;
}

/**
 * Registers one family's handlers with its `HttpApiBuilder` group, each
 * wrapped in the boundary, after {@link checkFamily}. The generic fold
 * trades the builder's per-endpoint inference for a single registration
 * seam — which is why completeness is the runtime check.
 *
 * @since 0.27.0
 * @category layers
 */
export const layerFamily = <ApiId extends string, Groups extends HttpApiGroup.Constraint, R>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  family: Family<R>,
  options?: Options<R>,
): FamilyLayer<R> => {
  const erased = erase(api);
  checkFamily(erased, family);
  const respond =
    options?.respond ?? (<A, E>(effect: Effect.Effect<A, E, R>) => ServerErrors.respond(effect));
  // Every handler wrapped in the boundary, registered in one `handleAll`
  // over the erased group; completeness is the runtime check above.
  // Index-signature keyed (`string | number`, as the erased group's endpoint
  // map is), so the builder sees every endpoint handled.
  const wrapped: { readonly [endpoint: string]: ErasedHandler<R> } = R.map(
    family.handlers,
    (handler) => {
      const dispatch = routed(handler);
      return (request: ErasedRequest) => respond(dispatch(request));
    },
  );
  return HttpApiBuilder.group(erased, family.group, (handlers) => handlers.handleAll(wrapped));
};

/**
 * The api's full router layer: `HttpApiBuilder.layer` over every family's
 * {@link layerFamily}, the platform no-ops and the middleware provided, the
 * handlers' per-request services left as the layer's requirement. The
 * middleware is {@link Options.middleware} over
 * `Middleware.layerCreatedLocation`, so a create endpoint is served whatever
 * set the caller passes.
 *
 * @since 0.16.0
 * @category layers
 */
export const layer = <ApiId extends string, Groups extends HttpApiGroup.Constraint, R>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  families: ReadonlyArray<Family<R>>,
  options?: Options<R>,
): Layer.Layer<never, never, HttpRouter.HttpRouter | HttpRouter.Request<"Requires", R>> => {
  const erased = erase(api);
  checkRegistry(erased, families);
  const [first, ...rest] = families.map((family) => layerFamily(erased, family, options));
  if (first === undefined)
    throw declarationError("Registry.layer: at least one family is required");
  const groups = rest.reduce((merged, next) => Layer.merge(merged, next), first);
  return HttpApiBuilder.layer(erased).pipe(
    Layer.provideMerge(groups),
    Layer.provide(layerPlatform),
    // `Endpoint.create` requires `CreatedLocation`, which `Options.middleware`
    // does not name: provide the live one under the caller's set, which comes
    // later in the merge and so wins when it carries its own.
    Layer.provide(
      Layer.mergeAll(
        Middleware.layerCreatedLocation,
        options?.middleware ?? Middleware.layerHostNegotiated,
      ),
    ),
  );
};

/**
 * The Fetch-shaped api handler {@link webHandler} builds. The caller supplies
 * the per-request service context (built fresh per request by its runtime).
 *
 * @since 0.16.0
 * @category models
 */
export interface WebHandler<R> {
  readonly handler: (request: Request, context: Context.Context<R>) => Promise<Response>;
  readonly dispose: () => Promise<void>;
}

/**
 * Builds the router once and exposes a Fetch-shaped handler: `(request,
 * context) => Promise<Response>`, where `context` carries the per-request
 * services the families' handlers require.
 *
 * @example
 * ```ts
 * import { Context, Effect, Schema } from "effect"
 * import { HttpApi } from "effect/http-api"
 * import { Endpoint, Group, MEDIA_TYPE, Resource } from "@thomasfosterau/effect-jsonapi"
 * import { Assemble, Registry } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.NonEmptyString } })
 * const Api = HttpApi.make("blog").add(Group.make(Article, Endpoint.get(Article)))
 *
 * const articles = {
 *   group: "articles",
 *   handlers: {
 *     get: ({ params }: { readonly params: { readonly id: string } }) =>
 *       Effect.map(
 *         Assemble.resource({ type: "articles", id: params.id, attributes: { title: "Hi" } }),
 *         (document) => document as never
 *       )
 *   }
 * } satisfies Registry.FamilyFor<typeof Api.groups.articles>
 *
 * const program = Effect.gen(function* () {
 *   const { handler, dispose } = Registry.webHandler(Api, [articles])
 *   const response = yield* Effect.promise(() =>
 *     handler(new Request("http://localhost/articles/1", { headers: { accept: MEDIA_TYPE } }), Context.empty())
 *   )
 *   yield* Effect.promise(dispose)
 *   return response.status
 * })
 * console.log(Effect.runPromise(program).then(console.log))
 * // → 200
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export const webHandler = <ApiId extends string, Groups extends HttpApiGroup.Constraint, R = never>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  families: ReadonlyArray<Family<R>>,
  options?: Options<R> & { readonly disableLogger?: boolean },
): WebHandler<R> => {
  const web = HttpRouter.toWebHandler(layer(api, families, options), {
    disableLogger: options?.disableLogger ?? true,
  });
  return web;
};

// ---------------------------------------------------------------------------
// Deprecated names
// ---------------------------------------------------------------------------

/**
 * @deprecated Use {@link layerPlatform}.
 * @since 0.16.0
 * @category layers
 */
export const platformLayer: typeof layerPlatform = layerPlatform;

/**
 * @deprecated Use {@link layerFamily}.
 * @since 0.16.0
 * @category layers
 */
export const familyLayer: typeof layerFamily = layerFamily;
