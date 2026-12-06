/**
 * The JSON:API extensions one endpoint supports beyond the api-wide ones, as
 * an endpoint annotation the content-negotiation middleware reads.
 *
 * @internal
 */
import * as Context from "effect/Context";

/**
 * The key of an endpoint's own extension URIs.
 *
 * @internal
 */
export class EndpointExtensions extends Context.Service<
  EndpointExtensions,
  ReadonlyArray<string>
>()("effect-jsonapi/EndpointExtensions") {}
