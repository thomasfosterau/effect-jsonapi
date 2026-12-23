/**
 * An `HttpApi` whose groups and endpoints are read by name at runtime, for the
 * layers that build a group's handlers from its declarations. The builder's
 * per-endpoint inference does not apply to one.
 *
 * @internal
 */
import type * as Schema from "effect/Schema";
import type { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

type AnyCodec = Schema.Codec<unknown, unknown>;

// `HttpApiEndpoint.Top` leaves the services of an endpoint's schemas and
// middleware untyped, and so those of every layer built over it. None here:
// `HttpApiBuilder.layer` asks for them where it is given the api itself.
interface ErasedEndpoint extends HttpApiEndpoint.HttpApiEndpoint<
  string,
  HttpApiEndpoint.Top["method"],
  string,
  AnyCodec,
  AnyCodec,
  AnyCodec,
  AnyCodec,
  AnyCodec,
  AnyCodec
> {}

/** @internal */
export interface ErasedGroup extends HttpApiGroup.HttpApiGroup<string, ErasedEndpoint, boolean> {}

/** @internal */
export interface ErasedApi extends HttpApi.HttpApi<string, ErasedGroup> {}

/**
 * The request an erased group's builder hands every handler.
 *
 * @internal
 */
export type ErasedRequest = Parameters<HttpApiEndpoint.Handler<ErasedEndpoint, never, never>>[0];

/** @internal */
export function erase(api: HttpApi.Constraint): ErasedApi;
export function erase(api: HttpApi.Constraint): HttpApi.Constraint {
  return api;
}
