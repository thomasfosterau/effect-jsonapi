// effect's `HttpApiEndpoint` constructors guard `error` with an unexported
// conditional type (`ErrorNoStream`) that stays deferred for a generic error
// tuple, so no generic call can satisfy it. `make` is the same constructor
// with that guard dropped: every error list this library passes is a tuple
// of `ApiError` wires, which never stream. The codec mappings below copy
// effect's, so an endpoint's type is the one effect's constructor gives.
import type * as Schema from "effect/Schema";
import type { HttpMethod as Methods, HttpRouter } from "effect/http";

type HttpMethod = Methods.HttpMethod;
import { HttpApiEndpoint } from "effect/http-api";
import type { HttpApiSchema } from "effect/http-api";

type UnwrapReadonlyArray<S> = S extends ReadonlyArray<infer A> ? A : S;

type ExtractBufferedSuccess<S extends HttpApiEndpoint.SuccessConstraint> = Exclude<
  Extract<UnwrapReadonlyArray<S>, Schema.Top>,
  | HttpApiSchema.StreamSchema
  | HttpApiSchema.Upgrade
  | HttpApiSchema.WithHeaders<Schema.Top, Schema.Top>
>;

type ExtractStreamSuccess<S extends HttpApiEndpoint.SuccessConstraint> =
  UnwrapReadonlyArray<S> extends infer Success
    ? Success extends HttpApiSchema.StreamSchema
      ? Success
      : never
    : never;

type ExtractUpgradeSuccess<S extends HttpApiEndpoint.SuccessConstraint> =
  UnwrapReadonlyArray<S> extends infer Success
    ? Success extends HttpApiSchema.Upgrade<infer Headers>
      ? [Headers] extends [never]
        ? Success
        : HttpApiSchema.Upgrade<Schema.toCodecStringTree<Headers>>
      : never
    : never;

type ExtractWithHeadersSuccess<S extends HttpApiEndpoint.SuccessConstraint> =
  UnwrapReadonlyArray<S> extends infer Success
    ? Success extends HttpApiSchema.WithHeaders<infer Inner, infer Headers>
      ? HttpApiSchema.WithHeaders<
          Inner extends HttpApiSchema.StreamSchema ? Inner : Schema.toCodecJson<Inner>,
          Schema.toCodecStringTree<Headers>
        >
      : never
    : never;

/** @internal */
export type ToSuccessCodec<S extends HttpApiEndpoint.SuccessConstraint> = [
  ExtractBufferedSuccess<S>,
] extends [never]
  ? ExtractStreamSuccess<S> | ExtractUpgradeSuccess<S> | ExtractWithHeadersSuccess<S>
  : | Schema.toCodecJson<ExtractBufferedSuccess<S>>
    | ExtractStreamSuccess<S>
    | ExtractUpgradeSuccess<S>
    | ExtractWithHeadersSuccess<S>;

/** @internal */
export type ToJsonCodec<S> = [S] extends [never]
  ? never
  : [S] extends [Schema.Constraint]
    ? Schema.toCodecJson<S>
    : never;

/** @internal */
export type ToStringTreeCodec<S> = [S] extends [never]
  ? never
  : [S] extends [Schema.Struct.Fields]
    ? Schema.toCodecStringTree<Schema.Struct<S>>
    : [S] extends [Schema.Constraint]
      ? Schema.toCodecStringTree<S>
      : never;

/** @internal */
export type ToPayloadCodec<S> = [Exclude<S, HttpApiSchema.StreamSchema>] extends [never]
  ? Extract<S, HttpApiSchema.StreamSchema>
  : ToJsonCodec<Exclude<S, HttpApiSchema.StreamSchema>> | Extract<S, HttpApiSchema.StreamSchema>;

/** @internal */
export type ToSchema<
  S extends Schema.Struct.Fields | Schema.Constraint | ReadonlyArray<Schema.Constraint>,
> = S extends Schema.Struct.Fields
  ? Schema.Struct<S>
  : S extends ReadonlyArray<Schema.Constraint>
    ? S[number]
    : S;

/** The endpoint `make(method)` builds. @internal */
export type Built<
  Identifier extends string,
  Method extends HttpMethod,
  Path extends string,
  Params,
  Query,
  Payload extends HttpApiEndpoint.PayloadConstraintCodecs<Method>,
  Headers,
  Success extends HttpApiEndpoint.SuccessConstraint,
  Error extends ReadonlyArray<Schema.Top>,
> = HttpApiEndpoint.HttpApiEndpoint<
  Identifier,
  Method,
  Path,
  ToStringTreeCodec<Params>,
  ToStringTreeCodec<Query>,
  Method extends Methods.HttpMethod.WithBody
    ? ToPayloadCodec<ToSchema<Payload>>
    : ToStringTreeCodec<ToSchema<Payload>>,
  ToStringTreeCodec<Headers>,
  ToSuccessCodec<Success>,
  ToJsonCodec<Error[number]>
>;

// The options with every generic widened to its constraint: effect's guard
// is decidable there, and a tuple of plain schemas never streams.
interface Widened {
  readonly params?: Schema.Top;
  readonly query?: Schema.Top;
  readonly headers?: Schema.Top;
  readonly payload?: HttpApiEndpoint.PayloadConstraintCodecs<HttpMethod>;
  readonly success?: HttpApiEndpoint.SuccessConstraint;
  readonly error?: ReadonlyArray<Schema.Top>;
}

/**
 * The constructor `make(method)` returns, typed as effect's is.
 *
 * @internal
 */
export type Constructor<Method extends HttpMethod> = <
  const Identifier extends string,
  const Path extends HttpRouter.PathInput,
  Params extends Schema.Top = never,
  Query extends Schema.Top = never,
  Payload extends HttpApiEndpoint.PayloadConstraintCodecs<Method> = never,
  Headers extends Schema.Top = never,
  const Success extends HttpApiEndpoint.SuccessConstraint = HttpApiSchema.NoContent,
  const Error extends ReadonlyArray<Schema.Top> = never,
>(
  identifier: Identifier,
  path: Path,
  options: {
    readonly params?: Params;
    readonly query?: Query;
    readonly headers?: Headers;
    readonly payload?: Payload;
    readonly success?: Success;
    readonly error?: Error;
  },
) => Built<Identifier, Method, Path, Params, Query, Payload, Headers, Success, Error>;

/**
 * `HttpApiEndpoint.make(method)` for an error tuple of `ApiError` wires.
 *
 * @internal
 */
export function make<Method extends HttpMethod>(method: Method): Constructor<Method>;
// Erased: the endpoint effect's constructor builds from the same options,
// whose static types alone are widened here.
export function make(
  method: HttpMethod,
): (
  identifier: string,
  path: HttpRouter.PathInput,
  options: Widened,
) => HttpApiEndpoint.Constraint {
  return (identifier, path, options) => HttpApiEndpoint.make(method)(identifier, path, options);
}
