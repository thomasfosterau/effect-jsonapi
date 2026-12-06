/**
 * The endpoint annotations the package reads, as public keys, like
 * `HttpApi.ParseOptions` or `OpenApi.Summary` in Effect's own modules. The
 * `Endpoint` constructors set them; annotate a hand-built `HttpApiEndpoint`
 * with the same keys to opt it into what reads them: `ResourceService`
 * dispatch, `Handlers.links`, extension negotiation, and the middleware's 409
 * answers.
 *
 * Request-time policy is the `JsonApiConfig.Override` annotation.
 *
 * @since 0.27.0
 */
import * as extensions from "./internal/extensions.js";
import * as linkRoutes from "./internal/linkRoutes.js";
import * as operation from "./internal/operation.js";
import * as pagination from "./internal/pagination.js";
import * as servedTypes from "./internal/servedTypes.js";

/**
 * The JSON:API operation an endpoint implements, for one resource type (and
 * one relationship, for the relationship operations).
 *
 * @since 0.27.0
 * @category models
 */
export type OperationKind = operation.Kind;

/**
 * The JSON:API operation an endpoint implements. `ResourceService.layer`
 * dispatches on it, so a renamed or re-pathed endpoint is still served by
 * the operation it implements.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert"
 * import { Context, Schema } from "effect"
 * import { HttpApiEndpoint } from "effect/http-api"
 * import { Annotations } from "@thomasfosterau/effect-jsonapi"
 *
 * // A hand-built endpoint that `ResourceService.layer` serves as `get`.
 * const getArticle = HttpApiEndpoint.get("getArticle", "/articles/:id", {
 *   params: { id: Schema.String }
 * }).annotate(Annotations.Operation, { _tag: "get", type: "articles" })
 *
 * strictEqual(Context.getOrUndefined(getArticle.annotations, Annotations.Operation)?._tag, "get")
 * ```
 *
 * @since 0.27.0
 * @category annotations
 */
export const Operation: typeof operation.Operation = operation.Operation;

/**
 * @since 0.27.0
 * @category annotations
 */
export type Operation = operation.Operation;

/**
 * The JSON:API extension URIs one endpoint supports beyond those its
 * middleware serves. The content-negotiation middleware adds them for that
 * endpoint. `Endpoint.withExtensions` sets it.
 *
 * @since 0.27.0
 * @category annotations
 */
export const Extensions: typeof extensions.EndpointExtensions = extensions.EndpointExtensions;

/**
 * @since 0.27.0
 * @category annotations
 */
export type Extensions = extensions.EndpointExtensions;

/**
 * The link an endpoint's URL is: a resource's `self`, a relationship's
 * `self` (its linkage) or its `related` resource(s), named by
 * {@link resourceSelf}, {@link relationshipSelf} and
 * {@link relationshipRelated}. `Handlers.links` builds links from the
 * endpoints carrying it.
 *
 * @since 0.27.0
 * @category annotations
 */
export const LinkRoute: typeof linkRoutes.LinkRoutes = linkRoutes.LinkRoutes;

/**
 * @since 0.27.0
 * @category annotations
 */
export type LinkRoute = linkRoutes.LinkRoutes;

/**
 * The {@link LinkRoute} of a resource's `self` link.
 *
 * @since 0.27.0
 * @category constructors
 */
export const resourceSelf: (type: string) => string = linkRoutes.resourceSelf;

/**
 * The {@link LinkRoute} of a relationship's `self` link, its linkage.
 *
 * @since 0.27.0
 * @category constructors
 */
export const relationshipSelf: (type: string, name: string) => string = linkRoutes.relationshipSelf;

/**
 * The {@link LinkRoute} of a relationship's `related` link.
 *
 * @since 0.27.0
 * @category constructors
 */
export const relationshipRelated: (type: string, name: string) => string =
  linkRoutes.relationshipRelated;

/**
 * The resource types a create or update endpoint accepts in `data.type`.
 * The middleware answers a payload naming another type with 409 Conflict
 * instead of a 400.
 *
 * @since 0.27.0
 * @category annotations
 */
export const ServedTypes: typeof servedTypes.ServedTypes = servedTypes.ServedTypes;

/**
 * @since 0.27.0
 * @category annotations
 */
export type ServedTypes = servedTypes.ServedTypes;

/**
 * Marks an update endpoint whose payload carries the resource's `data.id`,
 * naming the path parameter it must equal. The middleware answers a
 * mismatch with 409 Conflict before the handler runs.
 *
 * @since 0.27.0
 * @category annotations
 */
export const PathIdentified: typeof servedTypes.PathIdentified = servedTypes.PathIdentified;

/**
 * @since 0.27.0
 * @category annotations
 */
export type PathIdentified = servedTypes.PathIdentified;

/**
 * The `Pagination.Strategy` a paged endpoint was built with, or none for
 * bare page fields. `ResourceService.layer` resolves a request's page and
 * writes its links and `meta` from it.
 *
 * @since 0.27.0
 * @category annotations
 */
export const Paging: typeof pagination.EndpointPaging = pagination.EndpointPaging;

/**
 * @since 0.27.0
 * @category annotations
 */
export type Paging = pagination.EndpointPaging;
