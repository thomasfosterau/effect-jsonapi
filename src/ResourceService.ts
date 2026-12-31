/**
 * The seam between a decoded JSON:API request and an application's data: a
 * {@link Service} per resource, and {@link layer}, which implements a whole
 * `Group.resource` (or `Group.make`) group over it, with `included`
 * resolution, pagination links and the specification's statuses.
 *
 * @since 0.24.0
 */
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import type * as Ordering from "effect/Ordering";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Struct from "effect/Struct";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import type { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Atomic from "./Atomic.js";
import * as Handlers from "./Handlers.js";
import { declaredKeys, orderPairs, type Pair } from "./internal/canonical.js";
import { assign } from "./internal/define.js";
import { declarationError } from "./internal/errors.js";
import { definedMember } from "./internal/members.js";
import { identifiersOf } from "./internal/linkage.js";
import { countParameter, includeValues } from "./internal/vocabulary.js";
import { windowOf } from "./internal/pagination.js";
import { strategyOf } from "./internal/strategy.js";
import { compareCodePoints } from "./internal/sortOrder.js";
import { serviceFree } from "./internal/schemaExt.js";
import { Completes } from "./internal/jobs.js";
import { type Kind, Operation } from "./internal/operation.js";
import type { ErasedService } from "./internal/erasedService.js";
import { type ErasedGroup, type ErasedRequest, erase } from "./internal/erasedGroup.js";
import { batchesFind, forResource, type Loaders, pairBatch } from "./internal/erasedService.js";
import * as Pagination from "./Pagination.js";
import * as Query from "./Query.js";
import * as Relationship from "./Relationship.js";
import type * as Resource from "./Resource.js";
import * as Conditional from "./internal/conditional.js";
import * as Version from "./internal/version.js";
import {
  JsonApiConfig,
  type ConditionalRequests,
  resolve as resolvePolicy,
} from "./JsonApiConfig.js";
import type { NoMembers } from "./Document.js";

// ---------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------

/**
 * The resource definitions a {@link Service} is typed against: anything
 * `Resource.make` or `Resource.extend` builds.
 *
 * @since 0.24.0
 * @category models
 */
export interface Definition extends Resource.Any {
  readonly Type: Handlers.ResourceValue;
  readonly Id: Schema.Top & { readonly Type: string };
  readonly createPayload: Schema.Top & { readonly Type: { readonly data: WriteData } };
  readonly updatePayload: Schema.Top & { readonly Type: { readonly data: WriteData } };
}

/**
 * The shape every create and update `data` member shares, which
 * {@link layer} reads to check the identifiers a write carries.
 *
 * @since 0.24.0
 * @category models
 */
export interface WriteData {
  readonly type: string;
  readonly id?: string;
  readonly attributes?: Record.ReadonlyRecord<string, unknown>;
  readonly relationships?: Record.ReadonlyRecord<string, { readonly data: Handlers.LinkageValue }>;
}

/**
 * A parsed `If-Match` header: any current version, or a list of validators.
 *
 * @since 0.33.0
 * @category models
 */
export type IfMatch = Conditional.IfMatch;

/**
 * The conditional options passed to an update or delete service member.
 *
 * @since 0.33.0
 * @category models
 */
export interface WriteOptions {
  /** The parsed header, or `Option.none()` when the request supplied none. */
  readonly ifMatch: Option.Option<IfMatch>;
}

/**
 * An update service member, with its conditional call signatures.
 *
 * @since 0.33.0
 * @category models
 */
export interface Update<Res extends Definition, E, R> {
  (id: IdOf<Res>, data: UpdateData<Res>): Effect.Effect<ValueOf<Res>, E, R>;
  (
    id: IdOf<Res>,
    data: UpdateData<Res>,
    options: { readonly ifMatch: Option.Option<never> },
  ): Effect.Effect<ValueOf<Res>, E, R>;
  (
    id: IdOf<Res>,
    data: UpdateData<Res>,
    options: WriteOptions & { readonly ifMatch: Option.Some<IfMatch> },
  ): Effect.Effect<ValueOf<Res>, E | ApiError.PreconditionFailed, R>;
  (
    id: IdOf<Res>,
    data: UpdateData<Res>,
    options: WriteOptions,
  ): Effect.Effect<ValueOf<Res>, E | ApiError.PreconditionFailed, R>;
}

/**
 * A delete service member, with its conditional call signatures.
 *
 * @since 0.33.0
 * @category models
 */
export interface Delete<Res extends Definition, E, R> {
  (id: IdOf<Res>): Effect.Effect<void, E, R>;
  (id: IdOf<Res>, options: { readonly ifMatch: Option.Option<never> }): Effect.Effect<void, E, R>;
  (
    id: IdOf<Res>,
    options: WriteOptions & { readonly ifMatch: Option.Some<IfMatch> },
  ): Effect.Effect<void, E | ApiError.PreconditionFailed, R>;
  (id: IdOf<Res>, options: WriteOptions): Effect.Effect<void, E | ApiError.PreconditionFailed, R>;
}

/**
 * The resource value a definition decodes to.
 *
 * @since 0.24.0
 * @category type-level
 */
export type ValueOf<Res extends Definition> = Res["Type"];

/**
 * The branded id of a definition.
 *
 * @since 0.24.0
 * @category type-level
 */
export type IdOf<Res extends Definition> = Res["Id"]["Type"];

/**
 * The `data` member of a create request, as the `create` endpoint decodes it.
 *
 * @since 0.24.0
 * @category type-level
 */
export type CreateData<Res extends Definition> = Res["createPayload"]["Type"]["data"];

/**
 * The `data` member of an update request, as the `update` endpoint decodes it.
 *
 * @since 0.24.0
 * @category type-level
 */
export type UpdateData<Res extends Definition> = Res["updatePayload"]["Type"]["data"];

/**
 * The decoded query of a read endpoint, as `Query.schema` nests it. A
 * service reads the members its endpoints declare; the rest are absent.
 *
 * @since 0.24.0
 * @category models
 */
export interface ReadQuery {
  readonly include?: ReadonlyArray<string>;
  readonly fields?: Handlers.Fields;
}

/**
 * The decoded query of a collection endpoint (`list`, or a related to-many
 * the service pages itself). `filter` is whatever the endpoint's `filter`
 * option decodes: a field map's struct, or the `Filter` grammar's tree.
 *
 * @since 0.24.0
 * @category models
 */
export interface ListQuery extends ReadQuery {
  readonly sort?: ReadonlyArray<{ readonly field: string; readonly direction: "asc" | "desc" }>;
  readonly page?: Record.ReadonlyRecord<string, string | number>;
  readonly filter?: Record.ReadonlyRecord<string, unknown>;
  /**
   * The page the endpoint's `Pagination.Strategy` resolved from `page` and
   * `sort` (a `Pagination.OffsetPage`, `NumberPage`, `CursorPage`, …), when
   * the endpoint takes one as `page`: what to fetch, with the strategy's
   * defaults applied. Absent for bare page fields, which stay in `page`.
   *
   * @since 0.25.0
   */
  readonly pagination?: unknown;
}

/**
 * One page of a collection and the collection's unpaged total, from which
 * {@link layer} builds the pagination links.
 *
 * @since 0.24.0
 * @category models
 */
export interface Page<A> {
  readonly items: ReadonlyArray<A>;
  /**
   * The collection's unpaged total. The offset and page-number links need
   * it; a cursor page can leave it out.
   */
  readonly total?: number;
  /**
   * What the endpoint's `Pagination.Strategy` writes its links and `meta`
   * from (its `Served`, such as `Pagination.CursorServed`). Defaults to
   * `{ total }`, which is the offset and page-number strategies' `Served`.
   *
   * @since 0.25.0
   */
  readonly served?: unknown;
}

/**
 * What an application implements for one resource. Only `find` is required;
 * {@link layer} needs each other member exactly when the group declares the
 * endpoint that calls it, and checks that when the layer is built.
 *
 * Every operation fails with the application's own errors, which must be
 * ones the group declares. An operation that cannot find its resource fails
 * with the group's not-found error: the layer never invents a 404.
 *
 * Authorisation, field visibility and lifecycle hooks are wrappers around a
 * service, not callbacks of it: {@link authorize} wraps every read and write
 * of a service in one policy. A hand-written wrapper must cover `findMany`
 * (and `list` and `related`) as well as `find`, since `?include=` loads
 * through `findMany`.
 *
 * @since 0.24.0
 * @category models
 */
export interface Service<Res extends Definition, E = never, R = never> {
  /** `GET /<type>/:id`, and every read that starts from one resource. */
  readonly find: (id: IdOf<Res>, query: ReadQuery) => Effect.Effect<ValueOf<Res>, E, R>;
  /**
   * The batch loader `included` resolution calls once per level with every
   * id it reached; ids it does not return are left out of `included`.
   * Defaults to `find` per id, run concurrently, with failures dropped. It
   * must apply the same visibility rules as `find`.
   */
  readonly findMany?: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<ValueOf<Res>>, E, R>;
  /** `GET /<type>`. */
  readonly list?: (query: ListQuery) => Effect.Effect<Page<ValueOf<Res>>, E, R>;
  /** `POST /<type>`: the stored resource, answered 201. */
  readonly create?: (data: CreateData<Res>) => Effect.Effect<ValueOf<Res>, E, R>;
  /** `PATCH /<type>/:id`: the stored resource, answered 200. */
  readonly update?: Update<Res, E, R>;
  /** `DELETE /<type>/:id`, answered 204. */
  readonly delete?: Delete<Res, E, R>;
  /**
   * One page of a to-many relationship whose linkage the resource does not
   * carry inline (`Relationship.paginated`), for its related and
   * relationship endpoints. A relationship with inline linkage is read from
   * `find` and loaded through the include targets instead.
   */
  readonly related?: (
    id: IdOf<Res>,
    relationship: string,
    query: ListQuery,
  ) => Effect.Effect<Page<Handlers.ResourceValue>, E, R>;
  /**
   * How many members a `countable` to-many relationship of each resource in
   * `ids` has, for a read whose `?withCount=` names it. Called once per
   * requested relationship with every id the response carries, so answer it
   * with one grouped query. The answer is keyed by id, and an id it leaves
   * out counts zero.
   *
   * @since 0.34.0
   */
  readonly count?: (
    ids: ReadonlyArray<string>,
    relationship: string,
  ) => Effect.Effect<Record.ReadonlyRecord<string, number>, E, R>;
  /** `PATCH /<type>/:id/relationships/<name>`: replace the linkage. */
  readonly setRelationship?: (
    id: IdOf<Res>,
    relationship: string,
    data: Handlers.LinkageValue,
  ) => Effect.Effect<void, E, R>;
  /** `POST /<type>/:id/relationships/<name>`: add members to a to-many. */
  readonly addToRelationship?: (
    id: IdOf<Res>,
    relationship: string,
    data: ReadonlyArray<Handlers.ResourceIdentifierValue>,
  ) => Effect.Effect<void, E, R>;
  /** `DELETE /<type>/:id/relationships/<name>`: remove members from a to-many. */
  readonly removeFromRelationship?: (
    id: IdOf<Res>,
    relationship: string,
    data: ReadonlyArray<Handlers.ResourceIdentifierValue>,
  ) => Effect.Effect<void, E, R>;
}

/**
 * A {@link Service} with every member, as a built-in implementation
 * ({@link memory}, `SqlService.make`) answers one.
 *
 * @since 0.24.0
 * @category models
 */
export interface Complete<Res extends Definition, E = never, R = never> extends Service<Res, E, R> {
  readonly findMany: NonNullable<Service<Res, E, R>["findMany"]>;
  readonly list: NonNullable<Service<Res, E, R>["list"]>;
  readonly create: NonNullable<Service<Res, E, R>["create"]>;
  readonly update: NonNullable<Service<Res, E, R>["update"]>;
  readonly delete: NonNullable<Service<Res, E, R>["delete"]>;
  readonly related: NonNullable<Service<Res, E, R>["related"]>;
  readonly count: NonNullable<Service<Res, E, R>["count"]>;
  readonly setRelationship: NonNullable<Service<Res, E, R>["setRelationship"]>;
  readonly addToRelationship: NonNullable<Service<Res, E, R>["addToRelationship"]>;
  readonly removeFromRelationship: NonNullable<Service<Res, E, R>["removeFromRelationship"]>;
}

/**
 * Options of {@link layer}.
 *
 * @since 0.24.0
 * @category models
 */
export interface LayerOptions<Targets extends Handlers.IncludeTargets, NE = never> {
  /**
   * The loaders for the other types `?include=` and the related endpoints
   * reach, keyed by type: pass another service through {@link includeTarget}.
   * The group's own type is added from the service. A path that reaches a
   * type with no loader is a defect, answered 500.
   */
  readonly include?: Targets;
  /**
   * Options of the include walk: its concurrency and depth bound. Without a
   * `depth`, each endpoint walks as deep as the deepest include path its
   * query legalises (`Handlers.resolveIncluded`'s default where it publishes
   * no whitelist). A `depth` short of an endpoint's deepest legal path is a
   * defect when the layer is built, since the walk would answer 200 with an
   * incomplete `included`.
   */
  readonly resolve?: Handlers.ResolveIncludedOptions;
  /**
   * The failure for a write whose linkage names a resource that does not
   * exist, which the specification answers 404. When given, every
   * identifier a create, an update or a relationship write carries is loaded
   * through the include targets first, and the first one missing fails the
   * write with this error before the service runs. Without it, checking is
   * the service's job. `pointer` locates the identifier in the request
   * document (`/data/relationships/author/data`, `/data/1`), for the error's
   * `source.pointer`.
   */
  readonly missingTarget?: (identifier: Handlers.ResourceIdentifierValue, pointer: string) => NE;
  /**
   * The top-level `jsonapi` object every document the layer answers with
   * carries, e.g. `Document.v1_1`. Omitted by default.
   *
   * @since 0.26.0
   */
  readonly jsonapi?: Handlers.JsonApiObjectValue;
}

/**
 * The option of {@link layer} that implements some of a group's endpoints by
 * hand: an `Endpoint.action`, a hand-written endpoint, or one whose `success`
 * is overridden and so needs its own document. It receives the group's
 * `HttpApiBuilder` handlers, as `HttpApiBuilder.group` hands them, and may
 * return them directly or from an `Effect`; every endpoint it leaves
 * unhandled is implemented over the service.
 *
 * @since 0.26.0
 * @category models
 */
export interface HandlersOption<Group extends HttpApiGroup.Constraint, Return> {
  readonly handlers?: (handlers: HttpApiBuilder.Handlers.FromGroup<Group>) => Return;
}

/**
 * A service's batch loader, for another group's {@link LayerOptions.include}.
 *
 * It is the service's `findMany`, or else `find` per id, run concurrently
 * with failures dropped. A built-in service's `findMany` ({@link memory},
 * `SqlService.make`) is used only beside the `find` it was built with: next
 * to a replaced `find` (`{ ...service, find: authorisedFind }`) the loader
 * goes through that `find` instead, so `?include=` never loads around it.
 * {@link authorize} wraps every read at once.
 *
 * @since 0.24.0
 * @category constructors
 */
export function includeTarget<A extends Handlers.ResourceValue, E, R>(service: {
  readonly find: { find(id: string, query: ReadQuery): Effect.Effect<A, E, R> }["find"];
  readonly findMany?: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<A>, E, R>;
}): Handlers.IncludeTarget<A, E, R>;
// Erased over the id's brand: the include walk hands a loader the ids its own
// type's linkage carries, which the router decoded through the same `Id`.
export function includeTarget<E, R>(
  service: Loaders<E, R>,
): Handlers.IncludeTarget<Handlers.ResourceValue, E, R> {
  return Option.getOrElse(
    Option.filter(Option.fromUndefinedOr(service.findMany), (findMany) =>
      batchesFind(service.find, findMany),
    ),
    () => (ids: ReadonlyArray<string>) =>
      Effect.map(
        Effect.forEach(ids, (id) => Effect.option(service.find(id, {})), {
          concurrency: "unbounded",
        }),
        Array.getSomes,
      ),
  );
}

/**
 * A write a service is asked to make, as {@link AuthorizeOptions.write} sees
 * it: the member called (`_tag`) and its arguments.
 *
 * @since 0.30.0
 * @category models
 */
export type WriteRequest<Res extends Definition> =
  | { readonly _tag: "create"; readonly data: CreateData<Res> }
  | { readonly _tag: "update"; readonly id: IdOf<Res>; readonly data: UpdateData<Res> }
  | { readonly _tag: "delete"; readonly id: IdOf<Res> }
  | {
      readonly _tag: "setRelationship";
      readonly id: IdOf<Res>;
      readonly relationship: string;
      readonly data: Handlers.LinkageValue;
    }
  | {
      readonly _tag: "addToRelationship" | "removeFromRelationship";
      readonly id: IdOf<Res>;
      readonly relationship: string;
      readonly data: ReadonlyArray<Handlers.ResourceIdentifierValue>;
    };

/**
 * Who may see which resources, for {@link AuthorizeOptions.read}.
 *
 * @since 0.30.0
 * @category models
 */
export interface ReadPolicy<Res extends Definition, E, R> {
  /**
   * Each resource a read is about to answer: `Option.some` of it (or of a
   * redacted copy) to serve it, `Option.none()` to hide it.
   */
  readonly visible: (value: ValueOf<Res>) => Effect.Effect<Option.Option<ValueOf<Res>>, E, R>;
  /**
   * The failure for a resource `visible` hides from `find` or a write:
   * usually the group's not-found error, so a hidden resource and a missing
   * one look alike.
   */
  readonly hidden: (id: string) => E;
}

// The wire names of a resource's declared attributes, input-only ones
// (`resource: false`) included: every key a write payload may carry.
type DeclaredAttributeNames<Res extends Definition> = {
  readonly [K in keyof NonNullable<Res["declaredAttributes"]> & string]: Resource.WireNameOf<
    NonNullable<Res["declaredAttributes"]>[K],
    K
  >;
}[keyof NonNullable<Res["declaredAttributes"]> & string];

// The wire names of a resource's relationships.
type RelationshipNames<Res extends Definition> = {
  readonly [K in keyof Res["relationships"] & string]: Resource.WireNameOf<
    Res["relationships"][K],
    K
  >;
}[keyof Res["relationships"] & string];

// The wire names of the attributes the resource object carries — the declared
// ones minus the input-only — whose field is optional in the response schema
// (`Schema.optional` / `Schema.optionalKey`, or a descriptor projecting
// `resource: "optional"`): the only attributes a `read` predicate may name.
type OptionalAttributeNames<Res extends Definition> = {
  readonly [
    K in keyof Res["fields"]["attributes"]["fields"] & string
  ]: Res["fields"]["attributes"]["fields"][K] extends { readonly "~type.optionality": "optional" }
    ? Resource.WireNameOf<NonNullable<Res["declaredAttributes"]>[K], K>
    : never;
}[keyof Res["fields"]["attributes"]["fields"] & string];

// The wire names of the relationships whose key is optional in a resource
// object (linkage `"whenIncluded"` or `"optional"`): the only relationships a
// `read` predicate may name.
type OptionalRelationshipNames<Res extends Definition> = {
  readonly [K in keyof Res["relationships"] & string]: Res["relationships"][K] extends {
    readonly linkage: infer L;
  }
    ? L extends "always" | "never"
      ? never
      : Resource.WireNameOf<Res["relationships"][K], K>
    : never;
}[keyof Res["relationships"] & string];

/**
 * The field names — attributes and relationships, by wire name — that a
 * {@link FieldsPolicy}'s `read` predicate may name: exactly the ones whose
 * absence a resource object's response schema already admits, so hiding one
 * never invalidates a document. Naming any other field is a compile error.
 *
 * @since 0.36.0
 * @category type-level
 */
export type ReadableFieldNames<Res extends Definition> =
  | OptionalAttributeNames<Res>
  | OptionalRelationshipNames<Res>;

/**
 * The per-request field policy of {@link AuthorizeOptions.fields}: for each
 * named attribute or relationship (by wire name), optional `read` and `write`
 * predicates, each an `Effect<boolean, E, R>` over the viewer and the
 * request — not over the resource being served. `true` allows, `false` denies.
 *
 * A `read` predicate may only name a field of {@link ReadableFieldNames}:
 * one whose response schema is already optional, so leaving it out of an
 * answer keeps every document valid without changing any schema. A `write`
 * predicate may name any declared attribute (input-only ones included) or any
 * relationship.
 *
 * Each predicate is evaluated at most once per service call. Reads leave a
 * denied field out of every answer — `find`, `findMany` (so `included`),
 * `list`, and the results of `create` and `update` — and asking for it in
 * `fields[TYPE]` is not an error, the field is just absent; a denied
 * relationship also empties its related and `/relationships/…` endpoints,
 * its counts and the `include` paths through it. Filtering or sorting by a
 * denied field answers 400 with `source.parameter`. A write carrying a field
 * whose `write` or `read` predicate denies answers 403 with `source.pointer`
 * to that member (`/data/attributes/salary`), before the service is called.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert"
 * import { Effect, Schema } from "effect"
 * import { ApiError, Resource, ResourceService } from "@thomasfosterau/effect-jsonapi"
 *
 * // The viewer of this request; a real one comes from a service or the request.
 * const viewer = { admin: false }
 *
 * const Payroll = Resource.make("payrolls", {
 *   attributes: {
 *     name: Schema.String,
 *     salary: Schema.optional(Schema.Int), // optional: a `read` policy may name it
 *   },
 * })
 * class NotFound extends Schema.TaggedError<NotFound>()("NotFound", { id: Schema.String }) {}
 *
 * const payrolls = ResourceService.authorize(
 *   Payroll,
 *   ResourceService.memory<typeof Payroll, NotFound | ApiError.DuplicateId>(Payroll, {
 *     notFound: (id) => new NotFound({ id }),
 *     conflict: (id) => new ApiError.DuplicateId({ id }),
 *     initial: [
 *       Payroll.make({
 *         id: Payroll.Id.make("1"),
 *         attributes: { name: "Ada", salary: 100 },
 *       }),
 *     ],
 *   }),
 *   {
 *     fields: {
 *       salary: {
 *         read: Effect.sync(() => viewer.admin),
 *         write: Effect.sync(() => viewer.admin),
 *       },
 *     },
 *   },
 * )
 *
 * const program = Effect.gen(function* () {
 *   const service = yield* payrolls
 *   const value = yield* service.find(Payroll.Id.make("1"), {})
 *   deepStrictEqual(value.attributes, { name: "Ada" }) // `salary` is left out
 *   const update = service.update ?? (() => Effect.die("no update"))
 *   const denied = yield* Effect.flip(
 *     update(Payroll.Id.make("1"), {
 *       type: "payrolls",
 *       id: Payroll.Id.make("1"),
 *       attributes: { salary: 200 },
 *     }),
 *   )
 *   deepStrictEqual(denied, new ApiError.ForbiddenField({ field: "salary", pointer: "/data/attributes/salary" }))
 * })
 *
 * Effect.runSync(program)
 * ```
 *
 * @since 0.36.0
 * @category models
 */
export type FieldsPolicy<Res extends Definition, E, R> = {
  readonly [K in DeclaredAttributeNames<Res> | RelationshipNames<Res>]?: {
    /**
     * Whether the viewer may read the field. May only be given for a field of
     * {@link ReadableFieldNames}; naming it for any other is a compile error.
     */
    readonly read?: K extends ReadableFieldNames<Res> ? Effect.Effect<boolean, E, R> : never;
    /** Whether the viewer may write the field. */
    readonly write?: Effect.Effect<boolean, E, R>;
  };
};

/**
 * Options of {@link authorize}. Each policy is optional; the members of the
 * service it doesn't govern pass through.
 *
 * @since 0.30.0
 * @category models
 */
export interface AuthorizeOptions<Res extends Definition, E, R> {
  /**
   * The read policy, applied to every resource `find`, `findMany`, `list`,
   * `create` and `update` answer. A hidden resource fails `find`, `update`,
   * `delete` and the relationship writes with `hidden`, is left out of
   * `findMany` (so out of `included`) and of a `list` page (whose `total`
   * stays the service's; scope `list`'s query too when the count matters),
   * and makes `related` fail for its owner.
   */
  readonly read?: ReadPolicy<Res, E, R>;
  /**
   * Each member of a page `related` answers, which is a resource of the
   * relationship's target type: `Option.some` to serve it, `Option.none()`
   * to leave it out. The page's `total`, and every `count`, stays the
   * service's: a relationship whose hidden members' number is itself secret
   * should not be `countable`, or needs a `count` that leaves them out.
   */
  readonly related?: (
    value: Handlers.ResourceValue,
    relationship: string,
  ) => Effect.Effect<Option.Option<Handlers.ResourceValue>, E, R>;
  /** Runs before every write; fail it to refuse the write. */
  readonly write?: (request: WriteRequest<Res>) => Effect.Effect<void, E, R>;
  /**
   * The per-request field policy, applied to every read and write together:
   * see {@link FieldsPolicy}. A field its `read` predicate denies is left out
   * of every answer, its related and `/relationships/…` endpoints answer
   * empty, its counts zero and the `include` paths through it reach nothing;
   * a `filter` or `sort` naming it is refused 400; a write carrying a field
   * its `write` or `read` predicate denies is refused 403 with
   * `source.pointer` to the member, before the service runs. Declaring
   * {@link ApiError.ForbiddenField} and {@link ApiError.HiddenFieldParameter}
   * on the group's endpoints covers the two failures.
   *
   * @since 0.36.0
   */
  readonly fields?: FieldsPolicy<Res, E, R>;
}

// The member `K` of `O`, when it has one.
type MemberOf<O, K extends string> = O extends { readonly [P in K]?: infer M }
  ? NonNullable<M>
  : never;

// What a function member returns.
type Returns<F> = F extends (...args: never) => infer A ? A : never;

// The effects an {@link AuthorizeOptions}' members return.
type PolicyEffects<O> =
  | Returns<MemberOf<MemberOf<O, "read">, "visible">>
  | Returns<MemberOf<O, "related">>
  | Returns<MemberOf<O, "write">>
  | FieldGateEffects<MemberOf<O, "fields">>;

// The effects a `fields` policy's gates return: every `read` / `write`
// predicate of every named field.
type FieldGateEffects<F> = {
  readonly [K in keyof F]: F[K] extends {
    readonly read?: infer RE;
    readonly write?: infer WE;
  }
    ? Returns<NonNullable<RE>> | Returns<NonNullable<WE>>
    : never;
}[keyof F];

/**
 * The failures an {@link authorize} policy adds to a service: its `hidden`
 * error, whatever its members fail with, and — when it has a `fields` policy —
 * the field policy's own 403 and 400.
 *
 * @since 0.30.0
 * @category type-level
 */
export type AuthorizeError<O> =
  | Effect.Error<PolicyEffects<O>>
  | Returns<MemberOf<MemberOf<O, "read">, "hidden">>
  | (O extends { readonly fields: unknown }
      ? ApiError.ForbiddenField | ApiError.HiddenFieldParameter
      : never);

/**
 * The services an {@link authorize} policy's members require.
 *
 * @since 0.30.0
 * @category type-level
 */
export type AuthorizeServices<O> = Effect.Services<PolicyEffects<O>>;

/**
 * Wraps a service in one authorisation policy that governs all of its reads
 * and writes together: `find`, `findMany` (the batch loader `?include=` and
 * other groups' include targets call), `list`, `related`, and every write.
 * Prefer it to replacing members by hand, where a read left unwrapped (a raw
 * `findMany` beside an authorised `find`) answers what the others refuse.
 *
 * Members the service lacks stay absent, so the wrapped service serves the
 * same endpoints. Pass the service, or an effect that builds it, as
 * {@link layer} takes it.
 *
 * The optional `fields` policy decides, per request, which attributes and
 * relationships the viewer may read and write — see {@link FieldsPolicy}. A
 * field its `read` predicate denies is left out of every answer (`find`,
 * `findMany` and so `included`, `list`, the results of `create` and
 * `update`), its related and `/relationships/…` endpoints answer empty, its
 * counts zero and the `include` paths through it reach nothing; a `filter` or
 * `sort` naming it is refused with a 400, and a write carrying a field its
 * `write` or `read` predicate denies is refused with a 403 whose
 * `source.pointer` names the member, before the service is called. Declare
 * `ApiError.ForbiddenField` and `ApiError.HiddenFieldParameter` on the group's
 * endpoints to cover the two failures.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert"
 * import { Effect, Option, Schema } from "effect"
 * import { ApiError, Resource, ResourceService } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.String, published: Schema.Boolean }
 * })
 * class NotFound extends Schema.TaggedError<NotFound>()("NotFound", { id: Schema.String }) {}
 *
 * const articles = ResourceService.authorize(
 *   Article,
 *   ResourceService.memory<typeof Article, NotFound | ApiError.DuplicateId>(Article, {
 *     notFound: (id) => new NotFound({ id }),
 *     conflict: (id) => new ApiError.DuplicateId({ id }),
 *     initial: [
 *       Article.make({ id: Article.Id.make("1"), attributes: { title: "Out", published: true } }),
 *       Article.make({ id: Article.Id.make("2"), attributes: { title: "Draft", published: false } })
 *     ]
 *   }),
 *   {
 *     read: {
 *       visible: (article) =>
 *         Effect.succeed(article.attributes.published ? Option.some(article) : Option.none()),
 *       hidden: (id) => new NotFound({ id })
 *     }
 *   }
 * )
 *
 * const program = Effect.gen(function* () {
 *   const service = yield* articles
 *   const loaded = yield* ResourceService.includeTarget(service)(["1", "2"])
 *   deepStrictEqual(loaded.map((article) => article.id), ["1"])
 *   const draft = yield* Effect.flip(service.find(Article.Id.make("2"), {}))
 *   deepStrictEqual(draft, new NotFound({ id: "2" }))
 * })
 *
 * Effect.runSync(program)
 * ```
 *
 * @since 0.30.0
 * @category combinators
 */
export function authorize<
  Res extends Definition,
  E,
  R,
  O extends AuthorizeOptions<Res, unknown, unknown>,
>(
  resource: Res,
  service: Service<Res, E, R>,
  options: O,
): Service<Res, E | AuthorizeError<O>, R | AuthorizeServices<O>>;
export function authorize<
  Res extends Definition,
  E,
  R,
  O extends AuthorizeOptions<Res, unknown, unknown>,
  LE,
  LR,
>(
  resource: Res,
  service: Effect.Effect<Service<Res, E, R>, LE, LR>,
  options: O,
): Effect.Effect<Service<Res, E | AuthorizeError<O>, R | AuthorizeServices<O>>, LE, LR>;
// Erased: the policy reads and writes the values and arguments the service
// itself answers and takes; the field policy's own 403 / 400 ride the error
// channel beside it.
export function authorize<E, R, LE, LR>(
  _resource: Definition,
  service: Members<E, R> | Effect.Effect<Members<E, R>, LE, LR>,
  options: ErasedAuthorizeOptions<E, R>,
): Members<E | FieldFailure, R> | Effect.Effect<Members<E | FieldFailure, R>, LE, LR> {
  return Effect.isEffect(service)
    ? Effect.map(service, (built) => authorized<E | FieldFailure, R>(_resource, built, options))
    : authorized<E | FieldFailure, R>(_resource, service, options);
}

// A service's members as function-valued properties, which the wrapper
// passes around unbound.
interface Members<E, R> extends Loaders<E, R> {
  readonly list?: (query: ListQuery) => Effect.Effect<Page<Value>, E, R>;
  readonly create?: (data: WriteData) => Effect.Effect<Value, E, R>;
  readonly update?: (
    id: string,
    data: WriteData,
    options?: WriteOptions,
  ) => Effect.Effect<Value, E, R>;
  readonly delete?: (id: string, options?: WriteOptions) => Effect.Effect<void, E, R>;
  readonly related?: (
    id: string,
    relationship: string,
    query: ListQuery,
  ) => Effect.Effect<Page<Value>, E, R>;
  readonly count?: (
    ids: ReadonlyArray<string>,
    relationship: string,
  ) => Effect.Effect<Record.ReadonlyRecord<string, number>, E, R>;
  readonly setRelationship?: RelationshipWrite<Handlers.LinkageValue, E, R>;
  readonly addToRelationship?: RelationshipWrite<ReadonlyArray<Identifier>, E, R>;
  readonly removeFromRelationship?: RelationshipWrite<ReadonlyArray<Identifier>, E, R>;
}

type RelationshipWrite<D, E, R> = (
  id: string,
  relationship: string,
  data: D,
) => Effect.Effect<void, E, R>;

interface ErasedWriteRequest {
  readonly _tag: WriteRequest<Definition>["_tag"];
  readonly id?: string;
  readonly data?: unknown;
  readonly relationship?: string;
}

// One named field's predicates, erased.
interface ErasedFieldGate<E, R> {
  readonly read?: Effect.Effect<boolean, E, R>;
  readonly write?: Effect.Effect<boolean, E, R>;
}

// Method signatures, whose parameters compare bivariantly, so every
// `AuthorizeOptions<Res, E, R>` is one; called through `?.`, never unbound.
interface ErasedAuthorizeOptions<E, R> {
  readonly read?: {
    visible(value: Value): Effect.Effect<Option.Option<Value>, E, R>;
    hidden(id: string): E;
  };
  related?(value: Value, relationship: string): Effect.Effect<Option.Option<Value>, E, R>;
  write?(request: ErasedWriteRequest): Effect.Effect<void, E, R>;
  readonly fields?: { readonly [field: string]: ErasedFieldGate<E, R> };
}

// A resource value as a service stores it: `attributes` beside `relationships`.
interface StoredValue extends Value {
  readonly attributes?: Record.ReadonlyRecord<string, unknown>;
}

// One named field's evaluated gates, from a single evaluation per service call.
interface Gates {
  readonly read: boolean;
  readonly write: boolean;
}

// The field policy's own failures, which the erased wrapper constructs itself.
type FieldFailure = ApiError.ForbiddenField | ApiError.HiddenFieldParameter;

// `wrap` over a member the service may lack.
const around = <F, G>(member: Option.Option<F>, wrap: (member: F) => G): Option.Option<G> =>
  Option.map(member, wrap);

// The field names a decoded `filter` value names: a field map's keys, or
// every `field` member of a `Filter` grammar tree, at any depth.
const filterFieldNames = (nodes: ReadonlyArray<unknown>, into: Array<string>): void => {
  Array.forEach(nodes, (node) => {
    if (!Predicate.isObject(node)) return;
    if (Predicate.hasProperty(node, "field") && Predicate.isString(node.field))
      into.push(node.field);
    filterFieldNames(Record.values(node), into);
  });
};

// `record` without the hidden members, as a fresh record (`__proto__` safe).
const withoutHidden = <V>(
  record: Record.ReadonlyRecord<string, V>,
  hidden: MutableHashSet.MutableHashSet<string>,
): Record.ReadonlyRecord<string, V> => {
  const kept: Record<string, V> = {};
  Array.forEach(Record.toEntries(record), ([name, member]) => {
    if (!MutableHashSet.has(hidden, name)) assign(kept, name, member);
  });
  return kept;
};

// `relationships` with every hidden relationship left out: a to-one is removed
// whole (its key is optional in the response schema), and a to-many keeps its
// relationship object with empty linkage, so its `/relationships/…` endpoint
// still answers `data: []` rather than the `null` a to-many may not carry.
const withoutHiddenRelationships = (
  resource: Definition,
  relationships: NonNullable<Value["relationships"]>,
  hidden: MutableHashSet.MutableHashSet<string>,
): Record.ReadonlyRecord<string, NonNullable<Value["relationships"]>[string]> => {
  const kept: Record<string, NonNullable<Value["relationships"]>[string]> = {};
  Array.forEach(Record.toEntries(relationships), ([name, relationship]) => {
    if (!MutableHashSet.has(hidden, name)) {
      assign(kept, name, relationship);
    } else if (resource.relationships[name]?.kind === "many") {
      assign(kept, name, { ...relationship, data: [] });
    }
  });
  return kept;
};

const authorized = <E, R>(
  resource: Definition,
  service: Members<E, R>,
  options: ErasedAuthorizeOptions<E, R>,
): Members<E | FieldFailure, R> => {
  const policy = Option.fromUndefinedOr(options.read);
  const fields = options.fields;
  // Each named field's predicates, evaluated at most once per service call.
  const gates = (): Effect.Effect<Record.ReadonlyRecord<string, Gates>, E, R> =>
    fields === undefined
      ? Effect.succeed({})
      : Effect.map(
          Effect.forEach(
            Record.toEntries(fields),
            ([name, gate]) =>
              Effect.map(
                Effect.all(
                  [gate.read ?? Effect.succeed(true), gate.write ?? Effect.succeed(true)],
                  {
                    concurrency: "unbounded",
                  },
                ),
                ([read, write]): readonly [string, Gates] => [name, { read, write }],
              ),
            { concurrency: "unbounded" },
          ),
          (entries) => Record.fromEntries(entries),
        );
  // The names whose `read` predicate denied, from one evaluation.
  const hiddenOf = (all: Record.ReadonlyRecord<string, Gates>): ReadonlyArray<string> =>
    Array.filterMap(Record.toEntries(all), ([name, gate]) =>
      gate.read ? Result.failVoid : Result.succeed(name),
    );
  // `value` with every read-hidden field left out of it.
  const redact =
    (hidden: ReadonlyArray<string>) =>
    (value: Value): Value => {
      if (Array.isReadonlyArrayEmpty(hidden)) return value;
      const names = MutableHashSet.fromIterable(hidden);
      const stored: StoredValue = value;
      const { attributes: _attributes, relationships: _relationships, ...rest } = stored;
      const attributes = _attributes === undefined ? undefined : withoutHidden(_attributes, names);
      const relationships =
        _relationships === undefined
          ? undefined
          : withoutHiddenRelationships(resource, _relationships, names);
      return {
        ...rest,
        ...definedMember("attributes", attributes),
        ...definedMember(
          "relationships",
          relationships !== undefined && Record.isEmptyReadonlyRecord(relationships)
            ? undefined
            : relationships,
        ),
      };
    };
  // 400 for a `filter` or `sort` that names a read-hidden field: answering it
  // would reveal the field's values.
  const refuseHiddenQuery = (
    query: ListQuery,
    hidden: ReadonlyArray<string>,
  ): Effect.Effect<void, ApiError.HiddenFieldParameter> => {
    if (Array.isReadonlyArrayEmpty(hidden)) return Effect.void;
    const names = MutableHashSet.fromIterable(hidden);
    const sorted = Array.findFirst(query.sort ?? [], (term) =>
      MutableHashSet.has(names, term.field),
    );
    if (Option.isSome(sorted)) {
      return Effect.fail(
        new ApiError.HiddenFieldParameter({ field: sorted.value.field, parameter: "sort" }),
      );
    }
    if (query.filter !== undefined) {
      const named: Array<string> = [];
      filterFieldNames([query.filter], named);
      const found = Option.getOrUndefined(
        Array.findFirst(named, (name) => MutableHashSet.has(names, name)),
      );
      if (found !== undefined) {
        return Effect.fail(
          new ApiError.HiddenFieldParameter({ field: found, parameter: `filter[${found}]` }),
        );
      }
    }
    return Effect.void;
  };
  // 403 for a write that carries a field the viewer may not write or may not
  // read, with `source.pointer` to the member (`/data/…`; an atomic operation
  // rewrites the pointer under its own `/atomic:operations/N`).
  const refuseHiddenWrite = (
    all: Record.ReadonlyRecord<string, Gates>,
    request: ErasedWriteRequest,
  ): Effect.Effect<void, ApiError.ForbiddenField> => {
    const denied = (name: string): boolean =>
      Option.exists(Record.get(all, name), (gate) => !(gate.read && gate.write));
    const fail = (field: string, pointer: string): Effect.Effect<never, ApiError.ForbiddenField> =>
      Effect.fail(new ApiError.ForbiddenField({ field, pointer }));
    if (request.relationship !== undefined) {
      return denied(request.relationship) ? fail(request.relationship, "/data") : Effect.void;
    }
    const data = Predicate.isObject(request.data) ? request.data : undefined;
    const attributeKeys =
      data !== undefined && Predicate.isObject(data.attributes) ? Record.keys(data.attributes) : [];
    const relationshipKeys =
      data !== undefined && Predicate.isObject(data.relationships)
        ? Record.keys(data.relationships)
        : [];
    const attribute = Option.getOrUndefined(Array.findFirst(attributeKeys, denied));
    if (attribute !== undefined) return fail(attribute, `/data/attributes/${attribute}`);
    const relationship = Option.getOrUndefined(Array.findFirst(relationshipKeys, denied));
    if (relationship !== undefined) {
      return fail(relationship, `/data/relationships/${relationship}`);
    }
    return Effect.void;
  };
  const visible = (value: Value): Effect.Effect<Option.Option<Value>, E, R> =>
    Option.match(policy, {
      onNone: () => Effect.succeedSome(value),
      onSome: (read) => read.visible(value),
    });
  const shown =
    (id: string) =>
    (value: Value): Effect.Effect<Value, E, R> =>
      Option.match(policy, {
        onNone: () => Effect.succeed(value),
        onSome: (read) =>
          Effect.flatMap(read.visible(value), (seen) =>
            Effect.fromOption(seen, () => read.hidden(id)),
          ),
      });
  const keepVisible = (values: ReadonlyArray<Value>) =>
    Effect.map(Effect.forEach(values, visible, { concurrency: "unbounded" }), Array.getSomes);
  // A write may touch only a resource the read policy shows. The fields
  // policy is not evaluated again here: one evaluation per service call.
  const seen = (id: string): Effect.Effect<void, E, R> =>
    Option.isNone(policy)
      ? Effect.void
      : Effect.asVoid(Effect.flatMap(service.find(id, {}), shown(id)));
  const guarded = <A>(
    all: Record.ReadonlyRecord<string, Gates>,
    request: ErasedWriteRequest,
    write: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | ApiError.ForbiddenField, R> =>
    Effect.andThen(
      Effect.andThen(
        Effect.andThen(
          Option.match(Option.fromUndefinedOr(request.id), {
            onNone: () => Effect.void,
            onSome: seen,
          }),
          refuseHiddenWrite(all, request),
        ),
        options.write?.(request) ?? Effect.void,
      ),
      write,
    );
  const relatedMember = (relationship: string) => (value: Value) =>
    options.related?.(value, relationship) ?? Effect.succeedSome(value);
  const load = includeTarget(service);
  const relationshipWrite =
    <D>(
      tag: ErasedWriteRequest["_tag"],
      write: RelationshipWrite<D, E, R>,
    ): RelationshipWrite<D, E | FieldFailure, R> =>
    (id, relationship, data) =>
      Effect.flatMap(gates(), (all) =>
        guarded(all, { _tag: tag, id, relationship, data }, write(id, relationship, data)),
      );
  const member = <K extends keyof Members<E | FieldFailure, R>>(
    key: K,
    wrapped: Option.Option<Members<E | FieldFailure, R>[K]>,
  ) => definedMember(key, Option.getOrUndefined(wrapped));
  return pairBatch({
    find: (id: string, query: ReadQuery) =>
      Effect.flatMap(gates(), (all) => {
        const hidden = hiddenOf(all);
        return Effect.map(Effect.flatMap(service.find(id, query), shown(id)), redact(hidden));
      }),
    findMany: (ids: ReadonlyArray<string>) =>
      Effect.flatMap(gates(), (all) => {
        const hidden = hiddenOf(all);
        return Effect.map(Effect.flatMap(load(ids), keepVisible), (values) =>
          Array.map(values, redact(hidden)),
        );
      }),
    ...member(
      "list",
      around(
        Option.fromUndefinedOr(service.list),
        (list) => (query: ListQuery) =>
          Effect.flatMap(gates(), (all) => {
            const hidden = hiddenOf(all);
            return Effect.flatMap(refuseHiddenQuery(query, hidden), () =>
              Effect.map(
                Effect.flatMap(list(query), (page) =>
                  Effect.map(keepVisible(page.items), (items) => ({ ...page, items })),
                ),
                (page) => ({ ...page, items: Array.map(page.items, redact(hidden)) }),
              ),
            );
          }),
      ),
    ),
    ...member(
      "related",
      around(
        Option.fromUndefinedOr(service.related),
        (related) => (id: string, relationship: string, query: ListQuery) =>
          Effect.flatMap(gates(), (all) => {
            const hidden = hiddenOf(all);
            // A read-hidden relationship answers empty: its members, its
            // counts and the include paths through it are left out.
            if (Array.contains(hidden, relationship)) {
              return Effect.map(seen(id), (): Page<Value> => ({ items: [] }));
            }
            // A page of the resource's own type is redacted too; another
            // type's page is its own service's policy.
            const own = resource.relationships[relationship]?.ref().type === resource.type;
            return Effect.andThen(
              seen(id),
              Effect.flatMap(refuseHiddenQuery(query, hidden), () =>
                Effect.map(
                  Effect.flatMap(related(id, relationship, query), (page) =>
                    Effect.map(
                      Effect.forEach(page.items, relatedMember(relationship), {
                        concurrency: "unbounded",
                      }),
                      (items) => ({ ...page, items: Array.getSomes(items) }),
                    ),
                  ),
                  (page) => ({
                    ...page,
                    items: own ? Array.map(page.items, redact(hidden)) : page.items,
                  }),
                ),
              ),
            );
          }),
      ),
    ),
    // The layer counts for resources a read has already shown; a read-hidden
    // relationship's count is left out, and an id it leaves out counts zero.
    ...member(
      "count",
      around(
        Option.fromUndefinedOr(service.count),
        (count) => (ids: ReadonlyArray<string>, relationship: string) =>
          Effect.flatMap(gates(), (all) =>
            Array.contains(hiddenOf(all), relationship)
              ? Effect.succeed<Record.ReadonlyRecord<string, number>>({})
              : count(ids, relationship),
          ),
      ),
    ),
    ...member(
      "create",
      around(
        Option.fromUndefinedOr(service.create),
        (create) => (data: WriteData) =>
          Effect.flatMap(gates(), (all) => {
            const hidden = hiddenOf(all);
            return Effect.flatMap(guarded(all, { _tag: "create", data }, create(data)), (value) =>
              Effect.map(shown(value.id)(value), redact(hidden)),
            );
          }),
      ),
    ),
    ...member(
      "update",
      around(
        Option.fromUndefinedOr(service.update),
        (update) => (id: string, data: WriteData, options?: WriteOptions) =>
          Effect.flatMap(gates(), (all) => {
            const hidden = hiddenOf(all);
            return Effect.flatMap(
              guarded(all, { _tag: "update", id, data }, update(id, data, options)),
              (value) => Effect.map(shown(id)(value), redact(hidden)),
            );
          }),
      ),
    ),
    ...member(
      "delete",
      around(
        Option.fromUndefinedOr(service.delete),
        (remove) => (id: string, options?: WriteOptions) =>
          Effect.flatMap(gates(), (all) =>
            guarded(all, { _tag: "delete", id }, remove(id, options)),
          ),
      ),
    ),
    ...member(
      "setRelationship",
      around(Option.fromUndefinedOr(service.setRelationship), (write) =>
        relationshipWrite("setRelationship", write),
      ),
    ),
    ...member(
      "addToRelationship",
      around(Option.fromUndefinedOr(service.addToRelationship), (write) =>
        relationshipWrite("addToRelationship", write),
      ),
    ),
    ...member(
      "removeFromRelationship",
      around(Option.fromUndefinedOr(service.removeFromRelationship), (write) =>
        relationshipWrite("removeFromRelationship", write),
      ),
    ),
  });
};

/**
 * The failures a group's endpoints declare: what a {@link Service} for it
 * and {@link LayerOptions.missingTarget} may fail with.
 *
 * @since 0.24.0
 * @category type-level
 */
export type GroupError<
  Groups extends HttpApiGroup.Constraint,
  Id extends string,
> = HttpApiEndpoint.Errors<HttpApiGroup.Endpoints<HttpApiGroup.WithIdentifier<Groups, Id>>>;

// ---------------------------------------------------------------------------
// The generic handlers
// ---------------------------------------------------------------------------

type Identifier = Handlers.ResourceIdentifierValue;
type Value = Handlers.ResourceValue;

// The service member each operation calls, beyond `find`.
const requiredMember: Record.ReadonlyRecord<Kind["_tag"], Option.Option<keyof ErasedService>> = {
  get: Option.none(),
  list: Option.some("list"),
  create: Option.some("create"),
  update: Option.some("update"),
  delete: Option.some("delete"),
  related: Option.none(),
  relationship: Option.none(),
  updateRelationship: Option.some("setRelationship"),
  addRelationship: Option.some("addToRelationship"),
  removeRelationship: Option.some("removeFromRelationship"),
};

// The request the router hands each handler, as the endpoints declare it.
interface Request extends ErasedRequest {
  readonly params: { readonly id: string };
  readonly query: ListQuery;
  readonly payload: { readonly data: WriteData & Handlers.LinkageValue };
  readonly headers: { readonly "if-match"?: string };
}

// What a handler fails with beyond its service's own failures.
type WriteFailure = ApiError.PreconditionFailed | ApiError.PreconditionRequired;

type Handler<E, R> = (request: Request) => Effect.Effect<unknown, E | WriteFailure, R>;

// A group's handlers as its builder takes them. An index signature, as the
// erased group's endpoint map is, so the builder sees every endpoint handled.
interface Routes<E, R> {
  readonly [endpoint: string]: (request: ErasedRequest) => Effect.Effect<unknown, E, R>;
}

// A handler as the router calls it.
function routed<E, R>(
  handler: Handler<E, R>,
): (request: ErasedRequest) => Effect.Effect<unknown, E | WriteFailure, R>;
// Erased: the router hands a handler only requests its own endpoint decoded,
// and an `Endpoint.*` operation declares them in `Request`'s shape.
function routed<E, R>(handler: Handler<E, R>): Handler<E, R> {
  return handler;
}

// An identifier a write carries, and its JSON pointer in the request document.
type Pointed = readonly [identifier: Identifier, pointer: string];

// The identifiers of the linkage at `pointer`, each with its own pointer.
const pointedLinkage = (linkage: Handlers.LinkageValue, pointer: string): ReadonlyArray<Pointed> =>
  Predicate.isNull(linkage)
    ? []
    : "type" in linkage
      ? [[linkage, pointer]]
      : linkage.map((identifier, index) => [identifier, `${pointer}/${index}`] as const);

const linkageOf = (value: Value, relationship: string): Handlers.LinkageValue =>
  value.relationships?.[relationship]?.data ?? null;

const sameIdentifier =
  (left: Identifier) =>
  (right: Identifier): boolean =>
    left.type === right.type && left.id === right.id;

// An identifier's lookup key in the loaded-resources index.
const keyOf = (identifier: Identifier): string => `${identifier.type}:${identifier.id}`;

// The resources the identifiers name, loaded through the targets, indexed
// by `(type, id)` — the first load of an identifier wins, as a linear scan
// would. Building the index once keeps matching an identifier a lookup
// instead of a scan over every loaded row.
const loadIndex = <E, R>(
  identifiers: ReadonlyArray<Identifier>,
  targets: Handlers.IncludeTargets<E, R>,
): Effect.Effect<MutableHashMap.MutableHashMap<string, Value>, E, R> =>
  Effect.map(
    Effect.forEach(
      Array.dedupe(Array.map(identifiers, (identifier) => identifier.type)),
      (type) =>
        Option.match(Option.fromUndefinedOr(targets[type]), {
          onNone: () =>
            Effect.die(
              declarationError(
                `ResourceService.layer: no include target loads "${type}" resources`,
              ),
            ),
          onSome: (load) =>
            load(
              Array.map(
                Array.filter(identifiers, (identifier) => identifier.type === type),
                (identifier) => identifier.id,
              ),
            ),
        }),
      { concurrency: "unbounded" },
    ),
    (batches) => {
      const index = MutableHashMap.empty<string, Value>();
      Array.forEach(Array.flatten(batches), (value) => {
        const key = keyOf(value);
        if (!MutableHashMap.has(index, key)) MutableHashMap.set(index, key, value);
      });
      return index;
    },
  );

// The resources the identifiers name, loaded through the targets, in order;
// identifiers no target returns are left out.
const loadAll = <E, R>(
  identifiers: ReadonlyArray<Identifier>,
  targets: Handlers.IncludeTargets<E, R>,
): Effect.Effect<ReadonlyArray<Value>, E, R> =>
  Effect.map(loadIndex(identifiers, targets), (index) =>
    Array.getSomes(
      Array.map(identifiers, (identifier) => MutableHashMap.get(index, keyOf(identifier))),
    ),
  );

const pathFor = (endpoint: HttpApiEndpoint.Top, id: string): string =>
  endpoint.path.replace(":id", encodeURIComponent(id));

// The request's canonical query pairs, which every link carries.
const canonicalPairs = (endpoint: HttpApiEndpoint.Top, query: ListQuery): ReadonlyArray<Pair> => {
  const schema = endpoint.query;
  if (Predicate.isUndefined(schema)) return [];
  const flat = Schema.encodeUnknownSync(serviceFree(schema))(query);
  // Every `Endpoint.*` read declares its query through `Query.schema`, which
  // encodes to a flat record.
  if (!Predicate.isObject(flat)) {
    throw declarationError(`ResourceService: the query of "${endpoint.name}" encodes to no record`);
  }
  return orderPairs(flat, declaredKeys(schema.ast));
};

// A numeric bound of a decoded `page` member, by name.
const bound = (query: ListQuery, key: string): Option.Option<number> =>
  Option.filter(Option.fromUndefinedOr(query.page?.[key]), Predicate.isNumber);

// The resolved pages of the `Pagination` strategies, recognised by shape:
// the service is per resource, so `ListQuery.pagination` is untyped.
const isCursorPage = (page: unknown): page is Pagination.CursorPage =>
  Predicate.hasProperty(page, "size") &&
  Predicate.isNumber(page.size) &&
  Predicate.hasProperty(page, "after") &&
  Option.isOption(page.after) &&
  Predicate.hasProperty(page, "before") &&
  Option.isOption(page.before);

const member = (key: string, value: Option.Option<number>): Record.ReadonlyRecord<string, number> =>
  Option.match(value, { onNone: () => ({}), onSome: (count) => ({ [key]: count }) });

// The links of a collection document at `path` paged by bare page fields:
// the pagination links of the style the decoded `page` member names, or
// `self` alone.
const fieldLinks = (
  path: string,
  endpoint: HttpApiEndpoint.Top,
  query: ListQuery,
  total: Option.Option<number>,
): Handlers.LinksValue => {
  const pairs = canonicalPairs(endpoint, query);
  const offset = bound(query, "offset");
  const limit = bound(query, "limit");
  const number = bound(query, "number");
  const size = bound(query, "size");
  const self = {
    self: Array.isReadonlyArrayNonEmpty(pairs) ? `${path}?${Query.serialise(pairs)}` : path,
  };
  return Option.match(total, {
    onNone: () => self,
    onSome: (total) =>
      Option.isSome(offset) || Option.isSome(limit)
        ? Handlers.offsetPaginationLinks(
            path,
            { ...member("offset", offset), ...member("limit", limit) },
            total,
            { query: pairs },
          )
        : Option.isSome(number) || Option.isSome(size)
          ? Handlers.numberPaginationLinks(
              path,
              { ...member("number", number), ...member("size", size) },
              total,
              { query: pairs },
            )
          : self,
  });
};

// The page a collection endpoint's strategy resolves the request to, added to
// the query as `pagination`; the query unchanged without a strategy. The
// strategy's own errors, which the endpoint declares, are erased with it.
const resolvedPage = (endpoint: HttpApiEndpoint.Top, query: ListQuery): Effect.Effect<ListQuery> =>
  Option.match(strategyOf(endpoint), {
    onNone: () => Effect.succeed(query),
    onSome: (strategy) =>
      Effect.map(
        strategy.resolve({
          ...definedMember("page", query.page),
          ...definedMember("sort", query.sort),
        }),
        (pagination): ListQuery => ({ ...query, pagination }),
      ),
  });

// The `links` and `meta` of a collection document at `path` serving `page`:
// through the endpoint's strategy when it has one, else the bare-field links.
const pagedMembers = (
  path: string,
  endpoint: HttpApiEndpoint.Top,
  query: ListQuery,
  page: Option.Option<Page<unknown>>,
): { readonly links: Handlers.LinksValue; readonly meta?: Handlers.MetaValue } => {
  const total = Option.flatMap(page, (served) => Option.fromUndefinedOr(served.total));
  return Option.match(
    Option.all({
      strategy: strategyOf(endpoint),
      page,
      pagination: Option.fromUndefinedOr(query.pagination),
    }),
    {
      onNone: () => ({ links: fieldLinks(path, endpoint, query, total) }),
      onSome: ({ strategy, page: served, pagination }) => {
        const value = served.served ?? { total: served.total };
        return {
          links: strategy.links(path, pagination, value, {
            query: canonicalPairs(endpoint, query),
          }),
          ...Option.match(strategy.meta(pagination, value), {
            onNone: () => ({}),
            onSome: (meta) => ({ meta }),
          }),
        };
      },
    },
  );
};

// What every handler of one endpoint closes over.
interface Wiring<E, R> {
  readonly endpoint: HttpApiEndpoint.Top;
  readonly resource: Definition;
  readonly service: ErasedService<E, R>;
  readonly targets: Handlers.IncludeTargets<E, R>;
  readonly options: LayerOptions<Handlers.IncludeTargets<E, R>, E>;
  readonly conditionalRequests: ConditionalRequests;
  // The path of each relationship's related endpoint the group declares.
  readonly related: Record.ReadonlyRecord<string, string>;
  // The include walk's options, its depth reaching the endpoint's deepest
  // legal path.
  readonly resolve: Handlers.ResolveIncludedOptions;
}

// The `included` member of a read's document: absent without `?include=`.
const includedFor =
  <E, R>({ targets, resolve }: Wiring<E, R>) =>
  (primary: Parameters<typeof Handlers.resolveIncluded>[0], query: ReadQuery) =>
    Effect.map(
      Handlers.resolveIncluded(primary, Option.fromUndefinedOr(query.include), targets, resolve),
      (resolved) =>
        Option.match(resolved, {
          onNone: () => ({}),
          onSome: (included) => ({ included }),
        }),
    );

const project = (query: ReadQuery) => Handlers.project(query.fields);

// The `jsonapi` member of every document, when the layer was given one.
const versionOf = <E, R>({ options }: Wiring<E, R>) => definedMember("jsonapi", options.jsonapi);

const caller =
  <E, R>(service: ErasedService<E, R>) =>
  <K extends keyof ErasedService<E, R>>(key: K) =>
    // `layer` checked, when it was built, that the service has every member
    // the group's endpoints call.
    Option.getOrThrowWith(Option.fromUndefinedOr(service[key]), () =>
      declarationError(`ResourceService: the service has no \`${key}\``),
    );

// Fails with `missingTarget` for the first identifier no target loads.
const missingChecked = <E, R>(
  targets: Handlers.IncludeTargets<E, R>,
  missingTarget: Option.Option<(identifier: Identifier, pointer: string) => E>,
  pointed: ReadonlyArray<Pointed>,
): Effect.Effect<void, E, R> =>
  Option.match(missingTarget, {
    onNone: () => Effect.void,
    onSome: (missing) =>
      Array.isReadonlyArrayNonEmpty(pointed)
        ? Effect.flatMap(
            loadIndex(
              pointed.map(([identifier]) => identifier),
              targets,
            ),
            (index) =>
              Option.match(
                Array.findFirst(
                  pointed,
                  ([identifier]) => !MutableHashMap.has(index, keyOf(identifier)),
                ),
                {
                  onNone: () => Effect.void,
                  onSome: ([identifier, pointer]) => Effect.fail(missing(identifier, pointer)),
                },
              ),
          )
        : Effect.void,
  });

const checked = <E, R>(
  { targets, options }: Wiring<E, R>,
  pointed: ReadonlyArray<Pointed>,
): Effect.Effect<void, E, R> =>
  missingChecked(targets, Option.fromUndefinedOr(options.missingTarget), pointed);

// The identifiers of a resource object's relationships, `pointer` being the
// resource object's own.
const payloadIdentifiers = (data: WriteData, pointer: string): ReadonlyArray<Pointed> =>
  Array.flatMap(Record.toEntries(data.relationships ?? {}), ([name, relationship]) =>
    pointedLinkage(relationship.data, `${pointer}/relationships/${name}/data`),
  );

const writeOptions = <E, R>(
  wiring: Wiring<E, R>,
  header: Option.Option<string>,
): Result.Result<WriteOptions, WriteFailure> => {
  const declaration = Context.getOption(wiring.endpoint.annotations, Conditional.Annotation);
  if (
    wiring.conditionalRequests.validators !== "version" ||
    Option.isNone(declaration) ||
    declaration.value.preconditions === false
  ) {
    return Result.succeed({ ifMatch: Option.none() });
  }
  if (Option.isNone(header)) {
    return declaration.value.preconditions === "required"
      ? Result.fail(new ApiError.PreconditionRequired())
      : Result.succeed({ ifMatch: Option.none() });
  }
  return Option.match(Conditional.ifMatch(header.value), {
    onNone: () => Result.fail(new ApiError.PreconditionFailed()),
    onSome: (ifMatch) => Result.succeed({ ifMatch: Option.some(ifMatch) }),
  });
};

// The relationships the request asks to count, by the endpoint's count
// parameter.
const requestedCounts = (endpoint: HttpApiEndpoint.Top, query: ReadQuery): ReadonlyArray<string> =>
  Option.match(
    Option.flatMap(Option.fromUndefinedOr(endpoint.query), ({ ast }) => countParameter(ast)),
    {
      onNone: () => [],
      onSome: ({ name }) => {
        const names = Predicate.hasProperty(query, name) ? query[name] : [];
        return Array.isArray(names) ? Array.dedupe(Array.filter(names, Predicate.isString)) : [];
      },
    },
  );

type RelationshipValue = NonNullable<Value["relationships"]>[string];

// `value` with `count` in the `meta` of its relationship object `name`.
const withCount = (
  resource: Definition,
  value: Value,
  name: string,
  key: string,
  count: number,
): Value => {
  const relationship: RelationshipValue =
    value.relationships?.[name] ??
    (resource.relationships[name]?.kind === "paginated"
      ? Handlers.paginatedRelationship(value.type, value.id, name)
      : {});
  const meta = Predicate.isObject(relationship.meta) ? relationship.meta : {};
  return {
    ...value,
    relationships: {
      ...value.relationships,
      [name]: { ...relationship, meta: { ...meta, [key]: count } },
    },
  };
};

// The primary resources of a read with the counts its request asks for: one
// service call per relationship, for all of them together.
const counted =
  <E, R>({ endpoint, resource, service }: Wiring<E, R>) =>
  (values: ReadonlyArray<Value>, query: ReadQuery): Effect.Effect<ReadonlyArray<Value>, E, R> => {
    const requested = Array.filterMap(requestedCounts(endpoint, query), (name) =>
      Result.fromOption(
        Option.map(
          Option.flatMap(
            Option.fromUndefinedOr(resource.relationships[name]),
            Relationship.countKey,
          ),
          (key) => ({ name, key }),
        ),
        () => name,
      ),
    );
    if (Array.isReadonlyArrayEmpty(requested) || Array.isReadonlyArrayEmpty(values)) {
      return Effect.succeed(values);
    }
    const ids = Array.dedupe(Array.map(values, (value) => value.id));
    return Effect.map(
      Effect.forEach(
        requested,
        ({ name, key }) =>
          Effect.map(caller(service)("count")(ids, name), (counts) => ({ name, key, counts })),
        { concurrency: "unbounded" },
      ),
      (answers) =>
        Array.map(values, (value) =>
          Array.reduce(answers, value, (stamped, { name, key, counts }) =>
            withCount(
              resource,
              stamped,
              name,
              key,
              Option.getOrElse(Record.get(counts, value.id), () => 0),
            ),
          ),
        ),
    );
  };

// The handlers of the resource operations.
const resourceHandler = <E, R>(
  tag: "get" | "list" | "create" | "update" | "delete",
  wiring: Wiring<E, R>,
): Handler<E, R> => {
  const { endpoint, service } = wiring;
  const included = includedFor(wiring);
  const counts = counted(wiring);
  const version = versionOf(wiring);
  const call = caller(service);
  const handlers: Record.ReadonlyRecord<typeof tag, Handler<E, R>> = {
    get: ({ params, query }) =>
      Effect.flatMap(service.find(params.id, query), (value) =>
        Effect.map(
          Effect.all([included(value, query), counts([value], query)], {
            concurrency: "unbounded",
          }),
          ([members, [stamped = value]]) =>
            Handlers.data(stamped, {
              ...members,
              ...version,
              self: pathFor(endpoint, value.id),
              onResource: project(query),
            }),
        ),
      ),
    list: ({ query }) =>
      Effect.flatMap(resolvedPage(endpoint, query), (paged) =>
        Effect.flatMap(call("list")(paged), (page) =>
          Effect.map(
            Effect.all([included(page.items, paged), counts(page.items, paged)], {
              concurrency: "unbounded",
            }),
            ([members, items]) =>
              Handlers.collection(items, {
                ...members,
                ...version,
                ...pagedMembers(endpoint.path, endpoint, paged, Option.some(page)),
                onResource: project(paged),
              }),
          ),
        ),
      ),
    create: ({ payload }) =>
      Effect.map(
        Effect.andThen(
          checked(wiring, payloadIdentifiers(payload.data, "/data")),
          call("create")(payload.data),
        ),
        (value) => {
          const self = `${endpoint.path}/${encodeURIComponent(value.id)}`;
          return Handlers.data({ ...value, links: { self } }, { ...version, self });
        },
      ),
    update: ({ params, payload, headers }) => {
      const options = writeOptions(wiring, Option.fromUndefinedOr(headers?.["if-match"]));
      if (Result.isFailure(options)) return Effect.fail(options.failure);
      return Effect.map(
        Effect.andThen(
          checked(wiring, payloadIdentifiers(payload.data, "/data")),
          call("update")(params.id, payload.data, options.success),
        ),
        (value) => Handlers.data(value, { ...version, self: pathFor(endpoint, value.id) }),
      );
    },
    delete: ({ params, headers }) => {
      const options = writeOptions(wiring, Option.fromUndefinedOr(headers?.["if-match"]));
      return Result.isFailure(options)
        ? Effect.fail(options.failure)
        : call("delete")(params.id, options.success);
    },
  };
  return handlers[tag];
};

// The handlers of the relationship operations.
const relationshipHandler = <E, R>(
  tag: "related" | "relationship" | "updateRelationship" | "addRelationship" | "removeRelationship",
  relationship: string,
  wiring: Wiring<E, R>,
): Handler<E, R> => {
  const { endpoint, resource, service, targets } = wiring;
  const included = includedFor(wiring);
  const version = versionOf(wiring);
  const call = caller(service);
  const descriptor = Option.fromUndefinedOr(resource.relationships[relationship]);
  const inline = Option.exists(descriptor, Relationship.isLinkable);
  const toOne = Option.exists(descriptor, Relationship.isToOne);

  // Whether the request's `include` names the relationship or a path under
  // it — the only case a linkage document's `included` needs the members.
  const includeNames = (query: ListQuery): boolean => {
    const paths = query.include;
    if (Predicate.isUndefined(paths)) return false;
    const prefix = `${relationship}.`;
    return Array.some(paths, (path) => path === relationship || path.startsWith(prefix));
  };

  // The relationship's linkage and members: inline from `find`, or one page
  // of them from the service. The target loaders run only when the response
  // uses the members — `related` always serves them, a linkage document only
  // when `include` names the relationship — so a linkage-only request never
  // touches them.
  // `query` is the request's, with the page the endpoint's strategy resolved.
  const page = (id: string, request: ListQuery) =>
    inline
      ? Effect.flatMap(service.find(id, {}), (value) => {
          const linkage = linkageOf(value, relationship);
          const members =
            tag === "related" || includeNames(request)
              ? loadAll(identifiersOf(linkage), targets)
              : Effect.succeed(Array.empty<Value>());
          return Effect.map(members, (items) => ({
            linkage,
            items,
            served: Option.none<Page<unknown>>(),
            query: request,
          }));
        })
      : Effect.flatMap(resolvedPage(endpoint, request), (query) =>
          Effect.map(call("related")(id, relationship, query), (page) => ({
            linkage: Array.map(page.items, (item): Identifier => ({
              type: item.type,
              id: item.id,
            })),
            items: page.items,
            served: Option.some<Page<unknown>>(page),
            query,
          })),
        );
  // The `included` member of a linkage document: its include paths are
  // rooted at the relationship, so its name is the members themselves.
  const rooted = (items: ReadonlyArray<Value>, query: ReadQuery) =>
    Option.match(Option.fromUndefinedOr(query.include), {
      onNone: () => Effect.succeed({}),
      onSome: (paths) => {
        const prefix = `${relationship}.`;
        const own = Array.some(paths, (path) => path === relationship || path.startsWith(prefix));
        const further = Array.filterMap(paths, (path) =>
          path.startsWith(prefix) ? Result.succeed(path.slice(prefix.length)) : Result.failVoid,
        );
        return Effect.map(
          Handlers.resolveIncluded(items, Option.some(further), targets, wiring.resolve),
          (resolved) => ({
            included: [...(own ? items : []), ...Option.getOrElse(resolved, () => [])],
          }),
        );
      },
    });
  const relatedLink = (id: string) =>
    Option.match(Record.get(wiring.related, relationship), {
      onNone: () => ({}),
      onSome: (path) => ({ related: path.replace(":id", encodeURIComponent(id)) }),
    });
  const linkageDocument = (id: string, request: ListQuery) =>
    Effect.flatMap(page(id, request), (members) =>
      Effect.map(rooted(members.items, members.query), (compound) => {
        const paged = pagedMembers(pathFor(endpoint, id), endpoint, members.query, members.served);
        return Handlers.linkage(members.linkage, {
          ...compound,
          ...version,
          ...paged,
          links: { ...paged.links, ...relatedLink(id) },
          onResource: project(members.query),
        });
      }),
    );

  // A countable relationship's related collection says how many members it
  // has in its top-level `meta`, from what the read already knows.
  const relatedMeta = (
    linkage: Handlers.LinkageValue,
    served: Option.Option<Page<unknown>>,
    meta?: Handlers.MetaValue,
  ) =>
    Option.match(
      Option.all({
        key: Option.flatMap(descriptor, Relationship.countKey),
        count: Option.match(served, {
          onNone: () => Option.some(identifiersOf(linkage).length),
          onSome: ({ total }) => Option.fromUndefinedOr(total),
        }),
      }),
      {
        onNone: () => definedMember("meta", meta),
        onSome: ({ key, count }) => ({ meta: { [key]: count, ...meta } }),
      },
    );

  const handlers: Record.ReadonlyRecord<typeof tag, Handler<E, R>> = {
    related: ({ params, query }) =>
      Effect.flatMap(page(params.id, query), (members) =>
        Effect.map(included(members.items, query), (compound) => {
          const self = pathFor(endpoint, params.id);
          if (toOne) {
            return Handlers.data(Option.getOrNull(Array.head(members.items)), {
              ...compound,
              ...version,
              self,
              onResource: project(query),
            });
          }
          const paged = pagedMembers(self, endpoint, members.query, members.served);
          return Handlers.collection(members.items, {
            ...compound,
            ...version,
            ...paged,
            ...relatedMeta(members.linkage, members.served, paged.meta),
            onResource: project(members.query),
          });
        }),
      ),
    relationship: ({ params, query }) => linkageDocument(params.id, query),
    updateRelationship: ({ params, payload }) =>
      Effect.andThen(
        Effect.andThen(
          checked(wiring, pointedLinkage(payload.data, "/data")),
          call("setRelationship")(params.id, relationship, payload.data),
        ),
        linkageDocument(params.id, {}),
      ),
    addRelationship: ({ params, payload }) =>
      Effect.andThen(
        Effect.andThen(
          checked(wiring, pointedLinkage(payload.data, "/data")),
          call("addToRelationship")(params.id, relationship, identifiersOf(payload.data)),
        ),
        linkageDocument(params.id, {}),
      ),
    removeRelationship: ({ params, payload }) =>
      call("removeFromRelationship")(params.id, relationship, identifiersOf(payload.data)),
  };
  return handlers[tag];
};

// The hops of the deepest include path the endpoint's query legalises; none
// when its `include` publishes no whitelist (`Query.IncludeList`).
const deepestIncludePath = (endpoint: HttpApiEndpoint.Top): Option.Option<number> =>
  Option.flatMap(
    Option.flatMap(Option.fromUndefinedOr(endpoint.query), (query) => includeValues(query.ast)),
    (paths) =>
      Array.isReadonlyArrayNonEmpty(paths)
        ? Option.some(
            Array.max(
              Array.map(paths, (path) => path.split(".").length),
              Order.Number,
            ),
          )
        : Option.none(),
  );

// Whether some value of the endpoint's count parameter asks for a count.
const declaresCounts = (endpoint: HttpApiEndpoint.Top): boolean =>
  Option.exists(
    Option.flatMap(Option.fromUndefinedOr(endpoint.query), ({ ast }) => countParameter(ast)),
    ({ values }) => Array.isReadonlyArrayNonEmpty(values),
  );

// One endpoint's handler, after the checks `layer` makes when it is built.
const endpointHandler = <E, R>(
  group: string,
  endpoint: HttpApiEndpoint.Top,
  wiring: Omit<Wiring<E, R>, "endpoint" | "resolve">,
): Effect.Effect<
  readonly [string, (request: ErasedRequest) => Effect.Effect<unknown, E | WriteFailure, R>]
> => {
  const defect = (message: string) =>
    Effect.die(
      declarationError(
        `ResourceService.layer: the "${endpoint.identifier}" endpoint of "${group}" ${message}`,
      ),
    );
  return Option.match(Context.getOption(endpoint.annotations, Operation), {
    onNone: () =>
      defect(
        "was not built by an Endpoint.* operation; implement this group with HttpApiBuilder.group",
      ),
    onSome: (operation) => {
      const needed: ReadonlyArray<keyof ErasedService> = [
        ...Option.toArray(requiredMember[operation._tag]),
        ...(declaresCounts(endpoint) ? (["count"] as const) : []),
      ];
      const missing = Array.findFirst(needed, (key) => Predicate.isUndefined(wiring.service[key]));
      if (Option.isSome(missing)) return defect(`needs the service's \`${missing.value}\``);
      if (operation.type !== wiring.resource.type) {
        return defect(`serves "${operation.type}", not "${wiring.resource.type}"`);
      }
      if (Option.isSome(Context.getOption(endpoint.annotations, Completes))) {
        return defect(
          "declares a `completion`, which only the application can tell: implement it in the `handlers` option, with Handlers.pending and Handlers.completed",
        );
      }
      const configured = wiring.options.resolve?.depth;
      const deepest = deepestIncludePath(endpoint);
      if (configured !== undefined && Option.exists(deepest, (hops) => hops > configured)) {
        return defect(
          `legalises include paths ${Option.getOrElse(deepest, () => 0)} hops deep, past the walk's \`resolve.depth\` of ${configured}`,
        );
      }
      const resolve: Handlers.ResolveIncludedOptions = {
        ...wiring.options.resolve,
        ...definedMember("depth", configured ?? Option.getOrUndefined(deepest)),
      };
      const full = { ...wiring, endpoint, resolve };
      const handler =
        "relationship" in operation
          ? relationshipHandler(operation._tag, operation.relationship, full)
          : resourceHandler(operation._tag, full);
      return Effect.succeed([endpoint.identifier, routed(handler)] as const);
    },
  });
};

/**
 * Implements every endpoint of a JSON:API group over a {@link Service}: the
 * group `Group.resource` generates, or one `Group.make` assembles from the
 * `Endpoint.*` constructors, renamed and re-pathed endpoints included.
 *
 * Reads resolve `?include=` through the batched include walk (the service's
 * own loader plus {@link LayerOptions.include}), project `?fields[TYPE]=`,
 * answer `?withCount=` through the service's `count`, and build `self` and
 * pagination links from the endpoint's path and the request's canonical query. An endpoint paged by a `Pagination.Strategy`
 * resolves the request's page with it, hands the service the result as
 * {@link ListQuery.pagination} and writes the strategy's links and `meta`
 * from what the service's {@link Page} serves; bare page fields get offset
 * or page-number links from `page[offset]` / `page[limit]` or
 * `page[number]` / `page[size]`. Writes answer the endpoints' default
 * statuses: 201 with the created resource, 200 with the updated one or the
 * new linkage, 204 for a delete.
 *
 * Building the layer dies when the group has an endpoint no `Endpoint.*`
 * operation built (an `Endpoint.action`, a hand-written endpoint) or when
 * the service lacks a member one of its endpoints calls: implement such a
 * group by hand with `HttpApiBuilder.group`, or implement those endpoints
 * through {@link HandlersOption.handlers} and leave the rest to the service.
 * The generic handlers answer each endpoint with its default document, so an
 * endpoint whose `success` is overridden belongs in `handlers` too.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert"
 * import { Layer, Schema } from "effect"
 * import { HttpRouter } from "effect/http"
 * import { HttpApi, HttpApiBuilder } from "effect/http-api"
 * import { ApiError, Group, Middleware, Resource, ResourceService } from "@thomasfosterau/effect-jsonapi"
 * import { layerPlatform } from "@thomasfosterau/effect-jsonapi/Registry"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.String } })
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   fields: { id: Schema.String }
 * }) {}
 *
 * const Api = HttpApi.make("blog").add(Group.resource(Article, { error: [ArticleNotFound, ApiError.DuplicateId] }))
 *
 * const articles = ResourceService.memory<typeof Article, ArticleNotFound | ApiError.DuplicateId>(Article, {
 *   notFound: (id) => new ArticleNotFound({ id }),
 *   conflict: (id) => new ApiError.DuplicateId({ id }),
 *   initial: [Article.make({ id: Article.Id.make("1"), attributes: { title: "Hello" } })]
 * })
 *
 * const ApiLive = HttpApiBuilder.layer(Api).pipe(
 *   Layer.provide(ResourceService.layer(Api, "articles", Article, articles)),
 *   Layer.provide(Middleware.layer),
 *   Layer.provide(layerPlatform)
 * )
 *
 * const { dispose, handler } = HttpRouter.toWebHandler(ApiLive)
 * void handler(
 *   new Request("http://localhost/articles/1", { headers: { accept: "application/vnd.api+json" } })
 * ).then((response) => {
 *   strictEqual(response.status, 200)
 *   return dispose()
 * })
 * ```
 *
 * @since 0.24.0
 * @category layers
 */
export function layer<
  ApiId extends string,
  Groups extends HttpApiGroup.Constraint,
  const Id extends HttpApiGroup.Identifier<Groups>,
  Res extends Definition,
  E extends GroupError<Groups, Id>,
  R,
  const Targets extends Handlers.IncludeTargets = NoMembers,
  NE extends GroupError<Groups, Id> = never,
  LE = never,
  LR = never,
  Return = never,
>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  group: Id,
  resource: Res,
  service: Service<Res, E, R> | Effect.Effect<Service<Res, E, R>, LE, LR>,
  options?: LayerOptions<Targets, NE> &
    HandlersOption<HttpApiGroup.WithIdentifier<Groups, Id>, Return>,
): Layer.Layer<
  HttpApiGroup.Service<ApiId, Id>,
  LE | HttpApiBuilder.Handlers.Error<Return>,
  | LR
  | R
  | Handlers.IncludeTargetServices<Targets>
  | Exclude<HttpApiBuilder.Handlers.Context<Return>, Scope.Scope>
>;
export function layer<E, R, LE, LR, HE, HR>(
  api: HttpApi.Top,
  group: string,
  resource: Definition,
  service: ErasedService<E, R> | Effect.Effect<ErasedService<E, R>, LE, LR>,
  options?: LayerOptions<Handlers.IncludeTargets<E, R>, E> &
    HandlersOption<ErasedGroup, ErasedHandlers | Effect.Effect<ErasedHandlers, HE, HR>>,
) {
  return Layer.unwrap(
    Effect.gen(function* () {
      const resolved = Effect.isEffect(service) ? yield* service : service;
      const config = yield* Effect.service(JsonApiConfig);

      const found = Record.get(api.groups, group);
      const endpoints = Record.values(
        Option.getOrElse(
          Option.map(found, (group) => group.endpoints),
          () => ({}),
        ),
      );
      const annotations = Option.getOrElse(
        Option.map(found, (group) => group.annotations),
        () => Context.empty(),
      );
      const related = Record.fromEntries(
        Array.filterMap(endpoints, (endpoint) =>
          Result.fromOption(
            Option.flatMap(Context.getOption(endpoint.annotations, Operation), (operation) =>
              Predicate.isTagged(operation, "related") &&
              "relationship" in operation &&
              operation.type === resource.type
                ? Option.some([operation.relationship, endpoint.path] as const)
                : Option.none(),
            ),
            () => undefined,
          ),
        ),
      );
      const targets: Handlers.IncludeTargets<E, R> = {
        ...options?.include,
        [resource.type]: includeTarget(resolved),
      };
      return HttpApiBuilder.group(erase(api), group, (builder) =>
        Effect.gen(function* () {
          const handled = MutableHashSet.empty<string>();
          if (options?.handlers !== undefined) {
            const built = options.handlers(recording(builder, handled));
            if (Effect.isEffect(built)) yield* built;
          }
          const handlers = yield* Effect.forEach(
            Array.filter(
              endpoints,
              (endpoint) => !MutableHashSet.has(handled, endpoint.identifier),
            ),
            (endpoint) =>
              endpointHandler(group, endpoint, {
                resource,
                service: resolved,
                targets,
                options: options ?? {},
                conditionalRequests: resolvePolicy(config, { annotations }, endpoint)
                  .conditionalRequests,
                related,
              }),
            { concurrency: "unbounded" },
          );

          const all: Routes<E | WriteFailure, R> = Record.fromEntries(handlers);
          return builder.handleAll(all);
        }),
      );
    }),
  );
}

type ErasedHandlers = HttpApiBuilder.Handlers.FromGroup<ErasedGroup>;

// The group's handlers, noting each endpoint the `handlers` option implements
// so the generic handlers leave it alone.
const recording = (
  builder: ErasedHandlers,
  handled: MutableHashSet.MutableHashSet<string>,
): ErasedHandlers => {
  const note = (identifiers: ReadonlyArray<string | number>) =>
    Array.forEach(identifiers, (identifier) => MutableHashSet.add(handled, String(identifier)));
  const self: ErasedHandlers = Object.assign(Object.create(builder), {
    handle: (...args: Parameters<ErasedHandlers["handle"]>) => {
      builder.handle(...args);
      note([args[0]]);
      return self;
    },
    handleRaw: (...args: Parameters<ErasedHandlers["handleRaw"]>) => {
      builder.handleRaw(...args);
      note([args[0]]);
      return self;
    },
    handleAll: (handlers: Parameters<ErasedHandlers["handleAll"]>[0]) => {
      builder.handleAll(handlers);
      note(Record.keys(handlers));
      return self;
    },
  });
  return self;
};

// ---------------------------------------------------------------------------
// The in-memory service
// ---------------------------------------------------------------------------

/**
 * Options of {@link memory}.
 *
 * @since 0.24.0
 * @category models
 */
export interface MemoryOptions<Res extends Definition, E> {
  /** The failure for an id the store does not hold, e.g. the group's 404. */
  readonly notFound: (id: string) => E;
  /**
   * The failure for a create carrying a client-generated id the store already
   * holds — JSON:API 1.1 requires 409 Conflict there — e.g.
   * `(id) => new ApiError.DuplicateId({ id })`. A create never overwrites an
   * existing resource.
   */
  readonly conflict: (id: string) => E;
  /** The resources the store starts with. */
  readonly initial?: ReadonlyArray<ValueOf<Res>>;
  /**
   * The id of a created resource that carries none. Defaults to a counter
   * advanced past every id the store holds, so a server-generated id never
   * collides with an initial or client-generated one.
   */
  readonly id?: () => string;
}

interface Stored extends Value {
  readonly attributes?: Record.ReadonlyRecord<string, unknown>;
  readonly relationships?: Record.ReadonlyRecord<string, { readonly data?: Handlers.LinkageValue }>;
}

// Orders two values when `is` holds for both.
const ordered =
  <In, A extends In>(is: Predicate.Refinement<In, A>, order: Order.Order<A>) =>
  (left: In, right: In): Option.Option<Ordering.Ordering> =>
    is(left) && is(right) ? Option.some(order(left, right)) : Option.none();

const orderings = [
  ordered(Predicate.isNumber, Order.Number),
  ordered(Predicate.isString, Order.String),
  ordered(Predicate.isBoolean, Order.Boolean),
  ordered(Predicate.isDate, Order.Date),
];

// Orders attribute values as the sort profile defines (S-ORD-1…4): strings
// in code-point order, and NULL or an absent value after every value
// ascending (`Order.flip` on the term gives first descending). Values of
// different kinds tie.
const compareValues: Order.Order<unknown> = (left, right) => {
  const leftNull = Predicate.isNullish(left);
  const rightNull = Predicate.isNullish(right);
  if (leftNull && rightNull) return 0;
  if (leftNull) return 1;
  if (rightNull) return -1;
  if (Predicate.isString(left) && Predicate.isString(right)) return compareCodePoints(left, right);
  return Option.getOrElse(
    Option.firstSomeOf(Array.map(orderings, (compare) => compare(left, right))),
    (): Ordering.Ordering => 0,
  );
};

// A created resource's default for a relationship its payload leaves out:
// empty inline linkage, or the links of a paginated one.
const defaultRelationship = (
  type: string,
  id: string,
  name: string,
  descriptor: Relationship.Descriptor,
): Option.Option<object> =>
  !Relationship.isLinkable(descriptor)
    ? Option.some(Handlers.paginatedRelationship(type, id, name))
    : descriptor.kind === "many"
      ? Option.some({ data: [] })
      : descriptor.kind === "optional"
        ? Option.some({ data: null })
        : Option.none();

const isScalar = Predicate.or(
  Predicate.isString,
  Predicate.or(Predicate.isNumber, Predicate.isBoolean),
);

const unsupported = (message: string) =>
  Effect.die(declarationError(`ResourceService.memory ${message}`));

const permitted = (resource: Definition, value: Value, options?: WriteOptions): boolean =>
  Option.match(options?.ifMatch ?? Option.none(), {
    onNone: () => true,
    onSome: (precondition) => Version.matchesValue(resource, value, precondition),
  });

const currentForWrite = <E>(
  resource: Definition,
  values: ReadonlyArray<Stored>,
  id: string,
  notFound: (id: string) => E,
  options?: WriteOptions,
): Result.Result<Stored, E | ApiError.PreconditionFailed> => {
  const current = Array.findFirst(values, (value) => value.id === id);
  if (Option.isNone(current)) return Result.fail(notFound(id));
  return permitted(resource, current.value, options)
    ? Result.succeed(current.value)
    : Result.fail(new ApiError.PreconditionFailed());
};

/**
 * An in-memory {@link Service}, for tests, examples and prototypes. `list`
 * answers a filter map by equality on an attribute or a to-one
 * relationship's id, sorts by attributes in the sort profile's order
 * (code-point strings, NULLs last ascending, `id` as the tie-break) and
 * pages by the strategy's resolved {@link ListQuery.pagination} page —
 * offset, number or cursor — falling back to the bare `page[offset]` /
 * `page[limit]` or `page[number]` / `page[size]` fields when the endpoint
 * takes no strategy; a `Filter` grammar tree is a defect. A relationship
 * write is stored as given (pair it with {@link LayerOptions.missingTarget}
 * to refuse a missing target), and a `Relationship.paginated` relationship is
 * answered empty.
 *
 * @since 0.24.0
 * @category constructors
 */
export const memory = <Res extends Definition, E>(
  resource: Res,
  options: MemoryOptions<Res, E>,
): Effect.Effect<Complete<Res, E>> =>
  Effect.map(Ref.make<ReadonlyArray<Stored>>(options.initial ?? []), (store): Complete<Res, E> => {
    const counter = Ref.makeUnsafe((options.initial ?? []).length);
    // The next counter id no stored resource holds: the counter alone can
    // collide with an initial or client-generated id, so a collision advances
    // it and tries again.
    const nextFreshId = (): Effect.Effect<string> =>
      Effect.flatMap(
        Ref.updateAndGet(counter, (count) => count + 1),
        (count) =>
          Effect.flatMap(Ref.get(store), (values) =>
            Array.some(values, (value) => value.id === `${count}`)
              ? nextFreshId()
              : Effect.succeed(`${count}`),
          ),
      );
    const nextId = Option.match(Option.fromUndefinedOr(options.id), {
      onNone: nextFreshId,
      onSome: (id) => Effect.sync(id),
    });
    const read = (id: string): Effect.Effect<Stored, E> =>
      Effect.flatMap(Ref.get(store), (values) =>
        Effect.fromOption(
          Array.findFirst(values, (value) => value.id === id),
          () => options.notFound(id),
        ),
      );
    const write = (stored: Stored) =>
      Ref.update(store, (values) =>
        Array.some(values, (value) => value.id === stored.id)
          ? Array.map(values, (value) => (value.id === stored.id ? stored : value))
          : Array.append(values, stored),
      );
    // Whether a stored value's attribute, or to-one relationship's id, is
    // `expected`.
    const holds = (value: Stored, field: string) => (expected: string | number | boolean) =>
      Option.match(Option.fromUndefinedOr(value.attributes?.[field]), {
        onSome: (actual) => actual === expected,
        onNone: () =>
          Array.some(identifiersOf(linkageOf(value, field)), (linked) => linked.id === expected),
      });
    const filtered = (values: ReadonlyArray<Stored>, filter: ListQuery["filter"]) =>
      Predicate.isUndefined(filter)
        ? Effect.succeed(values)
        : Array.every(Record.values(filter), isScalar)
          ? Effect.succeed(
              Array.filter(values, (value) =>
                Array.every(Record.toEntries(filter), ([field, expected]) =>
                  isScalar(expected) ? holds(value, field)(expected) : true,
                ),
              ),
            )
          : unsupported("answers only equality filter maps");
    // The sort profile's order, with `id` as the final tie-break (S-ORD-4).
    const sorted = (values: ReadonlyArray<Stored>, sort: ListQuery["sort"]) =>
      Array.sortBy(
        ...Array.map(sort ?? [], (term) => {
          const ascending = Order.mapInput(
            compareValues,
            (value: Stored) => value.attributes?.[term.field],
          );
          return term.direction === "desc" ? Order.flip(ascending) : ascending;
        }),
        Order.mapInput(Order.String, (value: Stored) => value.id),
      )(values);
    // One page of `values` (already sorted): the strategy's resolved page
    // when the endpoint takes one, else the bare `page` fields. A cursor
    // page also reports `served`, which the strategy's links are built from.
    const paged = (
      values: ReadonlyArray<Stored>,
      query: ListQuery,
    ): Effect.Effect<{ readonly items: ReadonlyArray<Stored>; readonly served?: unknown }> => {
      const resolved = query.pagination;
      if (isCursorPage(resolved)) {
        const after = Option.getOrUndefined(resolved.after);
        const before = Option.getOrUndefined(resolved.before);
        const indexOf = (id: string) =>
          Option.getOrElse(
            Array.findFirstIndex(values, (value) => value.id === id),
            () => -1,
          );
        let start = 0;
        let end = resolved.size;
        if (after !== undefined) {
          const index = indexOf(after);
          if (index === -1) {
            return unsupported(`was given the cursor "${after}", which names no resource`);
          }
          start = index + 1;
          end = start + resolved.size;
        } else if (before !== undefined) {
          const index = indexOf(before);
          if (index === -1) {
            return unsupported(`was given the cursor "${before}", which names no resource`);
          }
          end = index;
          start = Math.max(0, end - resolved.size);
        }
        const items = values.slice(start, end);
        return Effect.succeed({
          items,
          served: {
            first: Option.map(Array.head(items), (item) => item.id),
            last: Option.map(Array.last(items), (item) => item.id),
            hasPrev: Option.some(start > 0),
            hasNext: Option.some(end < values.length),
            total: values.length,
          },
        });
      }
      if (
        Predicate.isUndefined(resolved) &&
        Array.some(Record.values(query.page ?? {}), Predicate.isString)
      ) {
        return unsupported("answers only numeric pages");
      }
      // One shared helper derives the window, so the two backends cannot
      // drift.
      const bounds = windowOf(query);
      const offset = Option.getOrElse(bounds.offset, () => 0);
      const limit = Option.getOrElse(bounds.limit, () => values.length);
      return Effect.succeed({ items: values.slice(offset, offset + limit) });
    };
    const setLinkage = (id: string, name: string, data: Handlers.LinkageValue) =>
      Effect.flatMap(read(id), (value) =>
        write({ ...value, relationships: { ...value.relationships, [name]: { data } } }),
      );
    const currentForUpdate = (
      values: ReadonlyArray<Stored>,
      id: string,
      writeOptions?: WriteOptions,
    ) => currentForWrite(resource, values, id, options.notFound, writeOptions);

    const service: Required<ErasedService<E, never>> = {
      find: read,
      findMany: (ids) =>
        Effect.map(Ref.get(store), (values) =>
          Array.filter(values, (value) => Array.contains(ids, value.id)),
        ),
      list: (query) =>
        Effect.flatMap(Ref.get(store), (values) =>
          Effect.flatMap(filtered(values, query.filter), (matching) => {
            const ordered = sorted(matching, query.sort);
            return Effect.map(paged(ordered, query), ({ items, served }) => ({
              items,
              total: ordered.length,
              ...definedMember("served", served),
            }));
          }),
        ),
      create: (data) =>
        Effect.flatMap(
          Option.match(Option.fromUndefinedOr(data.id), {
            onNone: () => nextId,
            onSome: Effect.succeed,
          }),
          (id) =>
            Effect.flatMap(Ref.get(store), (values) => {
              // A create with an id the store already holds is a conflict,
              // never an overwrite (JSON:API 1.1: 409).
              if (Array.some(values, (value) => value.id === id)) {
                return Effect.fail(options.conflict(id));
              }
              const stored: Stored = {
                type: resource.type,
                id,
                attributes: Record.filter(data.attributes ?? {}, Predicate.isNotUndefined),
                relationships: Record.getSomes(
                  Record.map(resource.relationships, (descriptor, name) =>
                    Option.orElse(Option.fromUndefinedOr(data.relationships?.[name]), () =>
                      defaultRelationship(resource.type, id, name, descriptor),
                    ),
                  ),
                ),
              };
              return Effect.as(write(stored), stored);
            }),
        ),
      update: (id, data, writeOptions) =>
        Effect.flatMap(
          Ref.modify(
            store,
            (
              values,
            ): readonly [
              Result.Result<Stored, E | ApiError.PreconditionFailed>,
              ReadonlyArray<Stored>,
            ] => {
              const current = currentForUpdate(values, id, writeOptions);
              if (Result.isFailure(current)) {
                return [Result.fail(current.failure), values] as const;
              }
              const updated: Stored = {
                ...current.success,
                attributes: {
                  ...current.success.attributes,
                  ...Record.filter(data.attributes ?? {}, Predicate.isNotUndefined),
                },
                relationships: { ...current.success.relationships, ...data.relationships },
              };
              return [
                Result.succeed(updated),
                Array.map(values, (value) => (value.id === id ? updated : value)),
              ] as const;
            },
          ),
          (result) => Effect.fromResult(result),
        ),
      delete: (id, writeOptions) =>
        Effect.flatMap(
          Ref.modify(
            store,
            (
              values,
            ): readonly [
              Result.Result<void, E | ApiError.PreconditionFailed>,
              ReadonlyArray<Stored>,
            ] => {
              const current = currentForUpdate(values, id, writeOptions);
              if (Result.isFailure(current)) {
                return [Result.fail(current.failure), values] as const;
              }
              return [
                Result.succeed(undefined),
                Array.filter(values, (value) => value.id !== id),
              ] as const;
            },
          ),
          (result) => Effect.fromResult(result),
        ),
      related: () => Effect.succeed({ items: [], total: 0 }),
      count: (ids, name) =>
        Effect.map(Ref.get(store), (values) =>
          Record.fromEntries(
            Array.map(
              Array.filter(values, (value) => Array.contains(ids, value.id)),
              (value) => [value.id, identifiersOf(linkageOf(value, name)).length] as const,
            ),
          ),
        ),
      setRelationship: setLinkage,
      addToRelationship: (id, name, data) =>
        Effect.flatMap(read(id), (value) =>
          setLinkage(
            id,
            name,
            Array.unionWith(identifiersOf(linkageOf(value, name)), data, (left, right) =>
              sameIdentifier(left)(right),
            ),
          ),
        ),
      removeFromRelationship: (id, name, data) =>
        Effect.flatMap(read(id), (value) =>
          setLinkage(
            id,
            name,
            Array.filter(
              identifiersOf(linkageOf(value, name)),
              (linked) => !Array.some(data, sameIdentifier(linked)),
            ),
          ),
        ),
    };
    // The store holds the values the resource decodes to (its `initial`
    // values, and the ones built here from decoded payloads), and each
    // operation reads its arguments through the resource's own shapes.
    return forResource<Res, E>(pairBatch(service));
  });

// ---------------------------------------------------------------------------
// The atomic operations endpoint
// ---------------------------------------------------------------------------

/**
 * One resource's writes for {@link operationsLayer}: its definition and the
 * {@link Service} the atomic operations on it dispatch to. Build it with
 * {@link writes}.
 *
 * @since 0.27.0
 * @category models
 */
export interface Writes<out E = never, out R = never, out LE = never> {
  readonly resource: Definition;
  readonly service: Effect.Effect<Partial<ErasedService<E, R>>, LE, R>;
}

/**
 * Pairs a resource with the service {@link operationsLayer} dispatches its
 * operations to: the same {@link Service} `layer` serves its REST group
 * over, so each write is implemented once. Pass the service, or an effect
 * that builds it; to share one built service (one in-memory store, say)
 * between the two layers, provide it as a context service and pass
 * `Effect.service(…)` to both. Only the members the operations
 * call are needed (`create` for an `add`, `update`, `delete` for a
 * `remove`, `setRelationship` / `addToRelationship` /
 * `removeFromRelationship` for the relationship operations); `find` and
 * `findMany`, when present, load the resource for `missingTarget`.
 *
 * @since 0.27.0
 * @category constructors
 */
export function writes<Res extends Definition, E = never, R = never>(
  resource: Res,
  service: Partial<Service<Res, E, R>>,
): Writes<E, R>;
export function writes<Res extends Definition, E = never, R = never, LE = never, LR = never>(
  resource: Res,
  service: Effect.Effect<Partial<Service<Res, E, R>>, LE, LR>,
): Writes<E, R | LR, LE>;
// A service value has no build error or requirement: its own signature,
// because inline in `operationsLayer`'s list the effect form's build
// parameters would be inferred from the list's constraint, as `unknown`.
export function writes<Res extends Definition, E, R, LE, LR>(
  resource: Res,
  service: Partial<Service<Res, E, R>> | Effect.Effect<Partial<Service<Res, E, R>>, LE, LR>,
): Writes<E, R | LR, LE> {
  return {
    resource,
    // An `ErasedService`'s members are method signatures, which compare
    // bivariantly, so every `Service<Res, E, R>` member is one.
    service: Effect.isEffect(service) ? service : Effect.succeed(service),
  };
}

/**
 * Options of {@link operationsLayer}.
 *
 * @since 0.27.0
 * @category models
 */
export interface OperationsLayerOptions<
  Targets extends Handlers.IncludeTargets,
  NE = never,
  TE = never,
  TR = never,
> {
  /**
   * Runs the request's operations as one unit, such as
   * `(effect) => sql.withTransaction(effect)`: the extension's operations
   * succeed or fail together, and only the application's store can roll
   * back. Without it the operations run in order and those before a failed
   * one stay applied.
   *
   * The added error `TE` and requirement `TR` are inferred from the function
   * (a generic `<A, E, R>(effect: Effect<A, E, R>) => Effect<A, E | TE, R | TR>`
   * like `Transaction.atomically` assigns to the erased parameter, so no
   * type arguments need naming). `TE` must be one of the operations
   * endpoint's declared errors.
   */
  readonly transaction?: (effect: Effect.Effect<never>) => Effect.Effect<unknown, TE, TR>;
  /**
   * The loaders for the types an operation's linkage names, keyed by type,
   * as {@link LayerOptions.include} takes them; every resource a
   * {@link writes} service with `find` stores is added.
   */
  readonly include?: Targets;
  /**
   * The failure for an operation whose linkage names a resource that does
   * not exist, as {@link LayerOptions.missingTarget}: checked before the
   * operation runs, after the request's earlier operations. `pointer`
   * locates the identifier in the request document
   * (`/atomic:operations/1/data/relationships/author/data`).
   */
  readonly missingTarget?: (identifier: Handlers.ResourceIdentifierValue, pointer: string) => NE;
}

// A decoded operations payload, erased: what every `Atomic` operations
// schema decodes to, checked again where the handler reads it.
const ErasedRef = Schema.Struct({
  type: Schema.String,
  id: Schema.optionalKey(Schema.String),
  lid: Schema.optionalKey(Schema.String),
});
type ErasedRef = typeof ErasedRef.Type;

// An operation's linkage, as the `Atomic` schemas decode it: refs that may be lid-based.
const ErasedLinkage = Schema.NullOr(Schema.Union([ErasedRef, Schema.Array(ErasedRef)]));
type ErasedLinkage = typeof ErasedLinkage.Type;

const ErasedWriteData = Schema.Struct({
  ...ErasedRef.fields,
  attributes: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  relationships: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Struct({ data: ErasedLinkage })),
  ),
});
type ErasedWriteData = typeof ErasedWriteData.Type;

const ErasedOperation = Schema.Struct({
  op: Schema.Literals(["add", "update", "remove"]),
  ref: Schema.optionalKey(
    Schema.Struct({ ...ErasedRef.fields, relationship: Schema.optionalKey(Schema.String) }),
  ),
  data: Schema.optionalKey(Schema.Union([ErasedWriteData, ErasedLinkage])),
});
type ErasedOperation = typeof ErasedOperation.Type;

const isOperations = Schema.is(
  Schema.Struct({ "atomic:operations": Schema.Array(ErasedOperation) }),
);

const unknownLid = (index: number, lid: string) =>
  new ApiError.BadRequest({
    detail: `Operation ${index} references lid "${lid}", which no earlier operation in the request created`,
  });

// 400: two `add` operations in one request created resources of the same
// type under the same `lid`. A `lid` is unique by type within the document.
class DuplicateLid extends ApiError.make<DuplicateLid>()("DuplicateLid", {
  status: 400,
  fields: { index: Schema.Int, lid: Schema.String },
  detail: (entry) =>
    `Operation ${entry.index} creates a resource with lid "${entry.lid}", which an earlier operation in the request already created for this type`,
  source: (entry) => ({ pointer: `${Atomic.operationPointer(entry.index)}/data/lid` }),
}) {}

// The operations run in the application's transaction, or as they are.
function transactional<TE, TR>(
  transaction: OperationsLayerOptions<Handlers.IncludeTargets, never, TE, TR>["transaction"],
): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | TE, R | TR>;
// Erased: a transaction answers its effect's own value, and adds its failures
// and services to the effect's. `transaction` declares its parameter
// `Effect<never>` so that a generic function is assignable to it.
function transactional<TE, TR>(
  transaction: (effect: Effect.Effect<never>) => Effect.Effect<unknown, TE, TR> = identity,
) {
  return transaction;
}

// The written resources' services, by type.
type Services<E, R> = Record.ReadonlyRecord<string, Partial<ErasedService<E, R>>>;

// What an operation fails with beyond its service's own failures. A `fields`
// policy's 403 is among them: the service wrapper builds it with the REST
// pointer, and the operation rewrites it under its own prefix below.
type OperationFailure =
  | ApiError.BadRequest
  | ApiError.PreconditionFailed
  | DuplicateLid
  | ApiError.ForbiddenField;

// An atomic operation's `ForbiddenField` pointer names the operation's own
// `/atomic:operations/N` prefix, where the REST write's `/data` pointer stands.
const repointed = <E>(index: number, error: E | OperationFailure): E | OperationFailure => {
  const prefix = Atomic.operationPointer(index);
  return error instanceof ApiError.ForbiddenField && error.pointer.startsWith("/data")
    ? new ApiError.ForbiddenField({
        field: error.field,
        pointer: `${prefix}${error.pointer}`,
      })
    : error;
};

// The handler of an atomic operations endpoint over the given writes.
const operationsHandler = <E, R>(
  endpoint: HttpApiEndpoint.Top,
  services: Services<E, R>,
  targets: Handlers.IncludeTargets<E, R>,
  options: OperationsLayerOptions<Handlers.IncludeTargets<E, R>, E, E, R>,
) => {
  const noContent = Array.some(globalThis.Array.from(endpoint.success), (schema) =>
    HttpApiSchema.isNoContent(schema.ast),
  );
  const onlyNoContent = Array.every(globalThis.Array.from(endpoint.success), (schema) =>
    HttpApiSchema.isNoContent(schema.ast),
  );
  const missing = (index: number, member: string, type: string) =>
    Effect.die(
      declarationError(
        `ResourceService.operationsLayer: operation ${index} needs the \`${member}\` of the "${type}" service`,
      ),
    );
  return ({
    payload,
  }: {
    readonly payload: unknown;
  }): Effect.Effect<unknown, E | OperationFailure, R> => {
    // The ids the request's `add` operations assigned, keyed by type then
    // lid: a `lid` uniquely identifies a resource *by type* within the
    // document, so the same lid string may name one article and one person.
    const lids = MutableHashMap.empty<string, MutableHashMap.MutableHashMap<string, string>>();
    const assignedId = (type: string, lid: string) =>
      Option.flatMap(MutableHashMap.get(lids, type), (ids) => MutableHashMap.get(ids, lid));
    const assignLid = (type: string, lid: string, id: string) => {
      const ids =
        Option.getOrUndefined(MutableHashMap.get(lids, type)) ??
        MutableHashMap.empty<string, string>();
      MutableHashMap.set(ids, lid, id);
      MutableHashMap.set(lids, type, ids);
    };
    const idOf = (index: number, ref: ErasedRef): Effect.Effect<string, ApiError.BadRequest> =>
      ref.id !== undefined
        ? Effect.succeed(ref.id)
        : Effect.fromOption(
            Option.flatMap(Option.fromUndefinedOr(ref.lid), (lid) => assignedId(ref.type, lid)),
            () => unknownLid(index, ref.lid ?? ""),
          );
    const identifierOf = (index: number, ref: ErasedRef) =>
      Effect.map(idOf(index, ref), (id): Identifier => ({ type: ref.type, id }));
    const linkageOf = (
      index: number,
      data?: ErasedLinkage,
    ): Effect.Effect<Handlers.LinkageValue, ApiError.BadRequest> =>
      Predicate.isNullish(data)
        ? Effect.succeed(null)
        : "type" in data
          ? identifierOf(index, data)
          : Effect.forEach(data, (ref) => identifierOf(index, ref), { concurrency: 1 });
    const relationshipsOf = (index: number, data: ErasedWriteData) =>
      Option.match(Option.fromUndefinedOr(data.relationships), {
        onNone: () => Effect.succeed({}),
        onSome: (relationships) =>
          Effect.map(
            Effect.forEach(
              Record.toEntries(relationships),
              ([key, value]) =>
                Effect.map(
                  linkageOf(index, value.data),
                  (linkage) => [key, { ...value, data: linkage }] as const,
                ),
              { concurrency: 1 },
            ),
            (entries) => ({ relationships: Record.fromEntries(entries) }),
          ),
      });
    const check = (pointed: ReadonlyArray<Pointed>): Effect.Effect<void, E, R> =>
      missingChecked(targets, Option.fromUndefinedOr(options.missingTarget), pointed);
    const call = <K extends keyof ErasedService<E, R>>(type: string, key: K) =>
      Option.match(
        Option.flatMap(Record.get(services, type), (service) =>
          Option.fromUndefinedOr(service[key]),
        ),
        {
          onNone: () => Option.none<NonNullable<ErasedService<E, R>[K]>>(),
          onSome: (member: NonNullable<ErasedService<E, R>[K]>) => Option.some(member),
        },
      );

    const apply = (
      operation: ErasedOperation,
      index: number,
    ): Effect.Effect<Atomic.ResultValue, E | OperationFailure, R> => {
      const ref = operation.ref;
      if (ref?.relationship !== undefined) {
        const relationship = ref.relationship;
        const write = <
          K extends "setRelationship" | "addToRelationship" | "removeFromRelationship",
        >(
          key: K,
          run: (
            member: NonNullable<ErasedService<E, R>[K]>,
            id: string,
            linkage: Handlers.LinkageValue,
          ) => Effect.Effect<void, E | ApiError.PreconditionFailed, R>,
        ) =>
          Option.match(call(ref.type, key), {
            onNone: () => missing(index, key, ref.type),
            onSome: (member) =>
              Effect.gen(function* () {
                const id = yield* idOf(index, ref);
                const linkage = yield* linkageOf(index, operation.data);
                // Removing a member already absent succeeds (§Updating To-Many
                // Relationships), so only what is linked is checked.
                if (key !== "removeFromRelationship") {
                  yield* check(pointedLinkage(linkage, `${Atomic.operationPointer(index)}/data`));
                }
                yield* run(member, id, linkage);

                return Atomic.emptyResult;
              }),
          });
        return Match.value(operation.op).pipe(
          Match.when("update", () =>
            write("setRelationship", (set, id, linkage) => set(id, relationship, linkage)),
          ),
          Match.when("add", () =>
            write("addToRelationship", (add, id, linkage) =>
              add(id, relationship, identifiersOf(linkage)),
            ),
          ),
          Match.when("remove", () =>
            write("removeFromRelationship", (remove, id, linkage) =>
              remove(id, relationship, identifiersOf(linkage)),
            ),
          ),
          Match.exhaustive,
        );
      }
      if (operation.op === "remove") {
        const target = ref ?? { type: "" };
        return Option.match(call(target.type, "delete"), {
          onNone: () => missing(index, "delete", target.type),
          onSome: (remove) =>
            Effect.as(Effect.flatMap(idOf(index, target), remove), Atomic.emptyResult),
        });
      }
      const data = operation.data;
      if (!Schema.is(ErasedWriteData)(data)) {
        return Effect.die(
          declarationError(
            `ResourceService.operationsLayer: operation ${index} carries no resource object`,
          ),
        );
      }
      const lid = data.lid;
      const rest = Struct.omit(data, ["lid", "relationships"]);
      if (operation.op === "add") {
        return Option.match(call(data.type, "create"), {
          onNone: () => missing(index, "create", data.type),
          onSome: (create) =>
            Effect.gen(function* () {
              // A `(type, lid)` pair already assigned in this request is a
              // client bug: the later `add` must not silently re-point it.
              if (lid !== undefined && Option.isSome(assignedId(data.type, lid))) {
                return yield* new DuplicateLid({ index, lid });
              }
              const resolved: WriteData = { ...rest, ...(yield* relationshipsOf(index, data)) };
              yield* check(payloadIdentifiers(resolved, `${Atomic.operationPointer(index)}/data`));
              const value = yield* create(resolved);

              if (lid !== undefined) assignLid(data.type, lid, value.id);
              return { data: value };
            }),
        });
      }
      return Option.match(call(data.type, "update"), {
        onNone: () => missing(index, "update", data.type),
        onSome: (update) =>
          Effect.gen(function* () {
            const id = yield* idOf(index, ref ?? data);
            const resolved: WriteData = { ...rest, id, ...(yield* relationshipsOf(index, data)) };
            yield* check(payloadIdentifiers(resolved, `${Atomic.operationPointer(index)}/data`));

            return { data: yield* update(id, resolved) };
          }),
      });
    };

    if (!isOperations(payload)) {
      return Effect.die(
        declarationError(
          `ResourceService.operationsLayer: "${endpoint.identifier}" decoded no atomic operations`,
        ),
      );
    }
    const run = Effect.forEach(
      payload["atomic:operations"],
      (operation, index) =>
        Effect.mapError(apply(operation, index), (error) => repointed(index, error)),
      { concurrency: 1 },
    );
    return Effect.map(transactional(options.transaction)(run), (entries) =>
      onlyNoContent || (noContent && Array.every(entries, (entry) => entry.data === undefined))
        ? undefined
        : Atomic.results(entries),
    );
  };
};

/**
 * Implements a group's atomic operations endpoint over the services of the
 * resources it writes: each operation runs, in order, through the
 * {@link Service} member its REST write endpoint calls in {@link layer}, so
 * an application that serves its writes both ways implements them once.
 *
 * | Operation | Service member |
 * | --- | --- |
 * | `add` | `create`, answered `{ data }` |
 * | `update` | `update`, answered `{ data }` |
 * | `remove` | `delete` |
 * | a relationship's `update` / `add` / `remove` | `setRelationship` / `addToRelationship` / `removeFromRelationship` |
 *
 * An `add`'s `lid` is assigned the id its service answered with, and the
 * later operations' `lid` refs, in `ref` and in relationship linkage, are
 * resolved to it before their service runs; a `lid` no earlier operation
 * assigned is a 400. The services see exactly what the REST writes hand
 * them. The endpoint answers `atomic:results`, one entry per operation, or
 * 204 when it declares `HttpApiSchema.NoContent` and no operation returned
 * data.
 *
 * Pass `transaction` to run the operations as one unit in the application's
 * store. Pair it with `Group.operations`, whose endpoint accepts exactly the
 * operations the REST group's writes make, and an operation's service member
 * always exists; one an `Endpoint.operations` endpoint accepts without a
 * member dies, answered 500.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert"
 * import { Context, Effect, Layer, Schema } from "effect"
 * import { HttpRouter } from "effect/http"
 * import { HttpApi, HttpApiBuilder } from "effect/http-api"
 * import { ApiError, Group, Middleware, Resource, ResourceService } from "@thomasfosterau/effect-jsonapi"
 * import { platformLayer } from "@thomasfosterau/effect-jsonapi/Registry"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.String } })
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   fields: { id: Schema.String }
 * }) {}
 *
 * const articles = Group.resource(Article, { error: [ArticleNotFound, ApiError.DuplicateId] })
 * const Api = HttpApi.make("blog").add(articles).add(Group.operations([articles]))
 *
 * // One service, built once: the REST writes and the atomic operations both call it.
 * class Articles extends Context.Service<
 *   Articles,
 *   ResourceService.Complete<typeof Article, ArticleNotFound | ApiError.DuplicateId>
 * >()("Articles") {}
 * const ArticlesLive = Layer.effect(
 *   Articles,
 *   ResourceService.memory<typeof Article, ArticleNotFound | ApiError.DuplicateId>(Article, {
 *     notFound: (id) => new ArticleNotFound({ id }),
 *     conflict: (id) => new ApiError.DuplicateId({ id })
 *   })
 * )
 *
 * const ApiLive = HttpApiBuilder.layer(Api).pipe(
 *   Layer.provide(ResourceService.layer(Api, "articles", Article, Effect.service(Articles))),
 *   Layer.provide(
 *     ResourceService.operationsLayer(Api, "operations", [
 *       ResourceService.writes(Article, Effect.service(Articles))
 *     ])
 *   ),
 *   Layer.provide(ArticlesLive),
 *   Layer.provide(Middleware.layer),
 *   Layer.provide(platformLayer)
 * )
 *
 * const { dispose, handler } = HttpRouter.toWebHandler(ApiLive)
 * void handler(
 *   new Request("http://localhost/operations", {
 *     method: "POST",
 *     headers: {
 *       "content-type": 'application/vnd.api+json;ext="https://jsonapi.org/ext/atomic"',
 *       accept: 'application/vnd.api+json;ext="https://jsonapi.org/ext/atomic"'
 *     },
 *     body: JSON.stringify({
 *       "atomic:operations": [{ op: "add", data: { type: "articles", attributes: { title: "Hi" } } }]
 *     })
 *   })
 * ).then((response) => {
 *   strictEqual(response.status, 200)
 *   return dispose()
 * })
 * ```
 *
 * @since 0.27.0
 * @category layers
 */
export function operationsLayer<
  ApiId extends string,
  Groups extends HttpApiGroup.Constraint,
  const Id extends HttpApiGroup.Identifier<Groups>,
  const W extends ReadonlyArray<Writes<GroupError<Groups, Id>, unknown, unknown>>,
  const Targets extends Handlers.IncludeTargets = NoMembers,
  NE extends GroupError<Groups, Id> = never,
  TE extends GroupError<Groups, Id> = never,
  TR = never,
>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  group: Id,
  writes: W,
  options?: OperationsLayerOptions<Targets, NE, TE, TR>,
): Layer.Layer<
  HttpApiGroup.Service<ApiId, Id>,
  W[number] extends Writes<unknown, unknown, infer LE> ? LE : never,
  | (W[number] extends Writes<unknown, infer R, unknown> ? R : never)
  | TR
  | Handlers.IncludeTargetServices<Targets>
>;
export function operationsLayer<E, R, LE>(
  api: HttpApi.Top,
  group: string,
  writes: ReadonlyArray<Writes<E, R, LE>>,
  options?: OperationsLayerOptions<Handlers.IncludeTargets<E, R>, E, E, R>,
) {
  return Layer.unwrap(
    Effect.map(
      Effect.forEach(
        writes,
        (entry) => Effect.map(entry.service, (service) => [entry.resource.type, service] as const),
        { concurrency: 1 },
      ),
      (resolved) => servedOperations(api, group, Record.fromEntries(resolved), options ?? {}),
    ),
  );
}

// The operations group's layer over the resolved services, by type.
const servedOperations = <E, R>(
  api: HttpApi.Top,
  group: string,
  services: Services<E, R>,
  options: OperationsLayerOptions<Handlers.IncludeTargets<E, R>, E, E, R>,
) => {
  const targets: Handlers.IncludeTargets<E, R> = {
    ...Record.fromEntries(
      Array.filterMap(Record.toEntries(services), ([type, service]) =>
        Predicate.isUndefined(service.find)
          ? Result.failVoid
          : Result.succeed([
              type,
              includeTarget({
                find: service.find,
                ...definedMember("findMany", service.findMany),
              }),
            ] as const),
      ),
    ),
    ...options.include,
  };
  const endpoints = Record.values(
    Option.getOrElse(
      Option.map(Record.get(api.groups, group), (found) => found.endpoints),
      () => ({}),
    ),
  );
  const all: Routes<E | OperationFailure, R> = Record.fromEntries(
    Array.map(endpoints, (endpoint) => [
      endpoint.identifier,
      // The router hands the handler the request its endpoint decoded.
      operationsHandler(endpoint, services, targets, options),
    ]),
  );
  return HttpApiBuilder.group(erase(api), group, (builder) => builder.handleAll(all));
};
