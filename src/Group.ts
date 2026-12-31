/**
 * JSON:API resource groups.
 *
 * Light sugar over `HttpApiGroup`: a group named after a resource type (or a
 * plain name, for heterogeneous endpoints like search), holding JSON:API
 * endpoints.
 *
 * ```ts skip-type-checking
 * const articles = Group.make(Article,
 *   Endpoint.get(Article, { include: true, error: [ArticleNotFound] }),
 *   Endpoint.list(Article, { page: Query.Page.Offset }),
 *   Endpoint.create(Article),
 *   Endpoint.update(Article, { error: [ArticleNotFound] }),
 *   Endpoint.delete(Article, { error: [ArticleNotFound] })
 * )
 *
 * // …or generate the whole group from the resource definition:
 * const articles = Group.resource(Article, { error: [ArticleNotFound] })
 *
 * const search = Group.make("search",
 *   Endpoint.collection([Article, Person], { identifier: "search", path: "/search", filter: { q: Schema.String } })
 * )
 *
 * // An empty group with `HttpApiGroup.make`'s options, filled through `add`
 * const people = Group.make(Person, { topLevel: true }).add(Endpoint.get(Person))
 *
 * const Api = HttpApi.make("blog").add(articles).add(search).add(people)
 * ```
 *
 * The result is a plain `HttpApiGroup`, so everything composes with vanilla
 * `HttpApi` / `HttpApiBuilder` / `HttpApiClient` / `HttpApiTest` / `OpenApi`.
 *
 * @since 0.1.0
 */
import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as ApiError from "./ApiError.js";
import * as Array from "effect/Array";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Atomic from "./Atomic.js";
import * as Endpoint from "./Endpoint.js";
import { AnyMeta, JsonApiObject, type NoMembers } from "./Document.js";
import { declarationError } from "./internal/errors.js";
import { atomicMembers } from "./internal/atomicExtension.js";
import { named } from "./internal/components.js";
import { AtomicOperation, type AtomicKind } from "./internal/operation.js";
import { definedMember } from "./internal/members.js";
import type * as InternalEndpoint from "./internal/endpoint.js";
import type * as Middleware from "./Middleware.js";
import type { PageOption } from "./internal/pagination.js";
import type * as Idempotency from "./Idempotency.js";
import type { AnySurface } from "./Include.js";
import * as Query from "./Query.js";
import type { Relationships } from "./Relationship.js";
import type {
  Any,
  ClientIdPresence,
  Id,
  Parameter,
  Resource,
  RelationshipName,
  SortKeys,
} from "./Resource.js";

/**
 * Creates an `HttpApiGroup` named after a resource's type — or after a plain
 * string, for groups that span several resource types — containing the given
 * endpoints.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { HttpApi } from "effect/http-api"
 * import { Endpoint, Group, Query, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString }
 * })
 * const Person = Resource.make("people", {
 *   attributes: { name: Schema.NonEmptyString }
 * })
 *
 * // A group named after a resource type
 * const articles = Group.make(
 *   Article,
 *   Endpoint.get(Article, { include: true }),
 *   Endpoint.list(Article, { page: Query.Page.Offset })
 * )
 *
 * // A group named after a plain string, for heterogeneous endpoints
 * const search = Group.make(
 *   "search",
 *   Endpoint.collection([Article, Person], { identifier: "search", path: "/search", filter: { q: Schema.String } })
 * )
 *
 * // An empty group with `HttpApiGroup.make`'s options, filled through `add`
 * const people = Group.make(Person, { topLevel: true }).add(Endpoint.get(Person))
 *
 * const Api = HttpApi.make("blog").add(articles).add(search).add(people)
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function make<
  const Type extends string,
  const Endpoints extends Array.NonEmptyReadonlyArray<HttpApiEndpoint.Top>,
>(
  resource: { readonly type: Type },
  ...endpoints: Endpoints
): HttpApiGroup.HttpApiGroup<Type, Endpoints[number]>;
export function make<
  const Name extends string,
  const Endpoints extends Array.NonEmptyReadonlyArray<HttpApiEndpoint.Top>,
>(name: Name, ...endpoints: Endpoints): HttpApiGroup.HttpApiGroup<Name, Endpoints[number]>;
export function make<const Type extends string, const TopLevel extends boolean = false>(
  resource: { readonly type: Type },
  ...options: readonly [options?: MakeOptions<TopLevel>]
): HttpApiGroup.HttpApiGroup<Type, never, TopLevel>;
export function make<const Name extends string, const TopLevel extends boolean = false>(
  name: Name,
  ...options: readonly [options?: MakeOptions<TopLevel>]
): HttpApiGroup.HttpApiGroup<Name, never, TopLevel>;
export function make(
  nameOrResource: string | { readonly type: string },
  ...rest: ReadonlyArray<HttpApiEndpoint.Top> | readonly [options?: MakeOptions<boolean>]
): HttpApiGroup.Top | HttpApiGroup.HttpApiGroup<string, never, boolean> {
  const identifier = Predicate.isString(nameOrResource) ? nameOrResource : nameOrResource.type;
  const [first, ...others] = rest;
  if (HttpApiEndpoint.isHttpApiEndpoint(first)) {
    const endpoints: ReadonlyArray<HttpApiEndpoint.Top> = others.filter(
      HttpApiEndpoint.isHttpApiEndpoint,
    );
    return HttpApiGroup.make(identifier).add(first, ...endpoints);
  }
  return HttpApiGroup.make(identifier, first);
}

/**
 * Options of {@link make}'s empty form, as `HttpApiGroup.make` takes them.
 *
 * @since 0.27.0
 * @category models
 */
export interface MakeOptions<TopLevel extends boolean> {
  /** Add the group's endpoints to the client's top level instead of under its name. */
  readonly topLevel?: TopLevel;
}

/**
 * Generates a complete `HttpApiGroup` from a resource definition — the group is
 * named after the resource's type and contains the full endpoint set produced
 * by {@link Endpoint.resource} (CRUD + relationship endpoints with derived
 * query parameters).
 *
 * This is the one-call "whole group from a resource" ergonomic. For finer
 * control — adding heterogeneous endpoints, dropping or replacing individual
 * endpoints — spread {@link Endpoint.resource} into {@link make} instead.
 * Custom actions (`Endpoint.action`, `Endpoint.collectionAction`) join
 * the generated group through its `add`:
 * `Group.resource(Article).add(Endpoint.action(Article, "publish"))`.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { HttpApi } from "effect/http-api"
 * import { ApiError, Group, Query, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.one(() => Person),
 *     comments: Relationship.paginated(() => Person)
 *   }
 * })
 *
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   fields: { id: Schema.String }
 * }) {}
 *
 * // CRUD + every relationship endpoint, fully typed:
 * const articles = Group.resource(Article, {
 *   error: [ArticleNotFound],
 *   page: Query.Page.Offset,
 *   endpoints: {
 *     // override the top-level defaults per endpoint:
 *     list: { filter: { author: Schema.optionalKey(Schema.String) } }
 *   }
 * })
 *
 * // A read-only resource: just get + list, no relationship endpoints:
 * const people = Group.resource(Person, {
 *   endpoints: { create: false, update: false, delete: false },
 *   relationships: false
 * })
 *
 * const Api = HttpApi.make("blog").add(articles).add(people)
 * ```
 *
 * @since 0.1.0 (`relationshipInclude` and `relationshipFields` since 0.18.0)
 * @category constructors
 */
export const resource = <
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
  const Endpoints extends Endpoint.EndpointsOption<
    Resource<Type, Attributes, Rels, Meta, IdSchema>,
    Meta
  > = NoMembers,
  const RelationshipsOpt extends Endpoint.RelationshipsOption<
    Resource<Type, Attributes, Rels, Meta, IdSchema>
  > = true,
  const Errors extends Endpoint.ErrorOption = readonly [],
  const Include extends Query.IncludeOption<Resource<Type, Attributes, Rels, Meta, IdSchema>> =
    true,
  const Fields extends boolean = true,
  const Sort extends
    | boolean
    | ReadonlyArray<SortKeys<Resource<Type, Attributes, Rels, Meta, IdSchema>>> = true,
  const Page extends PageOption = never,
  const Filter extends Query.FilterOption = never,
  const GMeta extends Schema.Top = Meta,
  const GIdem extends Idempotency.Option = false,
  const GRelInclude extends Endpoint.ResourceRelationshipIncludeOption = false,
  const GRelFields extends boolean = false,
  const GParams extends Schema.Struct.Fields = NoMembers,
  const GHeaders extends Schema.Struct.Fields = NoMembers,
  ResClientId extends false | ClientIdPresence = false,
>(
  resource: Parameter<Type, Attributes, Rels, Meta, IdSchema, ResClientId>,
  options?: Endpoint.ResourceOptions<
    Type,
    Attributes,
    Rels,
    Meta,
    IdSchema,
    Endpoints,
    RelationshipsOpt,
    Errors,
    Include,
    Fields,
    Sort,
    Page,
    Filter,
    GMeta,
    GIdem,
    GRelInclude,
    GRelFields,
    GParams,
    GHeaders
  >,
): HttpApiGroup.HttpApiGroup<
  Type,
  Endpoint.ResourceEndpoint<
    Type,
    Attributes,
    Rels,
    Meta,
    IdSchema,
    Endpoints,
    RelationshipsOpt,
    Errors,
    Include,
    Fields,
    Sort,
    Page,
    Filter,
    GMeta,
    GIdem,
    GRelInclude,
    GRelFields,
    GParams,
    GHeaders,
    ResClientId
  >
> =>
  make(
    resource,
    ...Endpoint.resource<
      Type,
      Attributes,
      Rels,
      Meta,
      IdSchema,
      Endpoints,
      RelationshipsOpt,
      Errors,
      Include,
      Fields,
      Sort,
      Page,
      Filter,
      GMeta,
      GIdem,
      GRelInclude,
      GRelFields,
      GParams,
      GHeaders,
      ResClientId
    >(resource, options),
  );

// ---------------------------------------------------------------------------
// The flat presets
// ---------------------------------------------------------------------------

/**
 * The media type a flat write registers its payload under — `application/json`,
 * not the JSON:API media type.
 *
 * The **external** contract is JSON:API: a host's `Negotiation` verdict
 * enforces §5 at the seam, and `Negotiation.requestForRouter` then relabels
 * every dispatched write to `application/json` once, globally, so the router
 * decodes the already-JSON body. Because that relabel is global, the
 * registration is all-or-nothing across the writes — one constant, not a
 * per-endpoint choice.
 *
 * @since 0.16.0
 * @category constants
 */
export const FLAT_PAYLOAD_MEDIA_TYPE = "application/json";

/**
 * The declarations a flat read-only group is built from.
 *
 * @since 0.16.0
 * @category models
 */
export interface FlatReadOnlyOptions<
  Res extends Schema.Top,
  List extends Query.FlatListStruct,
  Filters extends ReadonlyArray<Extract<keyof List["fields"], string>>,
  Surface extends AnySurface,
  TM extends Schema.Top = never,
> {
  readonly resource: Res;
  /** The flat `List<X>` input (the page cursor plus the family's own filters). */
  readonly list: List;
  /** Fields of `list` re-keyed to `filter[…]` on the wire — see `Query.flatList`. */
  readonly filters?: Filters;
  /**
   * The family's include surface (`Include.make`): its `included` union is
   * what the documents declare, its `paths` the whitelist the handlers
   * enforce. Omit for a family that serves no walk.
   */
  readonly include?: Surface;
  /**
   * The schema every to-many relationship object's `meta` is narrowed to in
   * the group's documents, primary data and `included` alike — the per-call
   * override of what each relationship declared with `Relationship.many` /
   * `paginated`'s `meta` option (see `Document.wire`). For a family whose
   * every to-many arm carries the same meta, such as `{ totalCount }`.
   *
   * @since 0.20.0
   */
  readonly toManyMeta?: TM;
}

/**
 * The declarations a flat CRUD group is built from.
 *
 * @since 0.16.0
 * @category models
 */
export interface FlatOptions<
  Res extends Schema.Top,
  List extends Query.FlatListStruct,
  Filters extends ReadonlyArray<Extract<keyof List["fields"], string>>,
  Surface extends AnySurface,
  Create extends Schema.Top,
  Update extends Schema.Top,
  Hidden extends boolean = false,
  TM extends Schema.Top = never,
> extends FlatReadOnlyOptions<Res, List, Filters, Surface, TM> {
  /** The flat `Create<X>` command input (attributes plus relationship ids) — not the JSON:API envelope. */
  readonly create: Create;
  /** The flat `Update<X>` command input, keyed by the required `id`. */
  readonly update: Update;
  /**
   * `true` when a committed write can be hidden from its own writer: `create`
   * and `update` then declare `Endpoint.WriteDocument`, which also admits the
   * `Endpoint.CommittedDocument` (the resource's identifier with
   * `meta.version`, no attributes) that `ResourceHandlers.make`'s
   * `hiddenWrite` answers. Off by default: the writes declare the full
   * resource document alone, and a typed client's success is unchanged.
   *
   * @since 0.17.0
   */
  readonly hiddenWrites?: Hidden;
}

const SHARED_FLAT_OPTIONS = {
  relationships: false,
  include: false,
  fields: false,
  sort: false,
} as const;

// The `included` union of a flat group's surface, or `never` without one. Named
// so the document constructors below receive it as an explicit type argument:
// inferred from `options.include?.included` while `Surface` is still generic,
// it widened to the constraint's `Schema.Top`, whose `DecodingServices` are
// `unknown`, so every endpoint's success schema, and a typed client's methods,
// asked for `unknown` services.
type SurfaceIncluded<Surface extends AnySurface> = Surface["included"];

const flatWire = <
  Res extends Schema.Top,
  List extends Query.FlatListStruct,
  const Filters extends ReadonlyArray<Extract<keyof List["fields"], string>>,
  Surface extends AnySurface,
  TM extends Schema.Top,
>(
  options: FlatReadOnlyOptions<Res, List, Filters, Surface, TM>,
) => {
  const documentOptions = {
    ...definedMember("included", options.include?.included),
    ...definedMember("toManyMeta", options.toManyMeta),
  };
  return {
    document: Endpoint.ResourceDocument<Res, SurfaceIncluded<Surface>, TM>(
      options.resource,
      documentOptions,
    ),
    collection: Endpoint.FlatCollectionDocument<Res, SurfaceIncluded<Surface>, TM>(
      options.resource,
      documentOptions,
    ),
    listQuery: Query.flatList(options.list, { ...definedMember("filters", options.filters) }),
  };
};

/**
 * A flat read-only `HttpApiGroup`: `list` and `get` only, for a resource
 * written by a pipeline and never through the api — a write to its URL is a
 * 404 route, not a 403 guard.
 *
 * Returns the group **and** the `list` wire query it built: the server's
 * collection handler spells its pagination links from the family's own list
 * query (`Query.canonicalPairs(listQuery)`), so a link's query and a
 * request's query cannot drift. Reading it back off
 * `group.endpoints.list.query` would lose the decoded type — `HttpApiGroup`
 * widens that member to `Schema.Top | undefined`. Call sites destructure:
 * `const { group, listQuery } = Group.flatReadOnly({ … })`.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Group, Resource } from "@thomasfosterau/effect-jsonapi"
 * import { FlatQuery } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * const Contest = Resource.make("contests", { attributes: { name: Schema.NonEmptyString } })
 * const ListContests = FlatQuery.listInput({ maxLimit: 100 }, {
 *   election: Schema.optionalKey(Schema.String)
 * })
 *
 * const { group, listQuery } = Group.flatReadOnly({
 *   resource: Contest,
 *   list: ListContests,
 *   filters: ["election"]
 * })
 * console.log(Object.keys(group.endpoints))
 * // → [ "list", "get" ]
 * console.log(Schema.decodeUnknownSync(listQuery)({ "filter[election]": "H", "page[limit]": 5 }))
 * // → { offset: 0, limit: 5, election: "H" }
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export const flatReadOnly = <
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  List extends Query.FlatListStruct,
  const Filters extends ReadonlyArray<Extract<keyof List["fields"], string>> = readonly [],
  Surface extends AnySurface = never,
  TM extends Schema.Top = never,
>(
  options: FlatReadOnlyOptions<
    Parameter<Type, Attributes, Rels, Meta, IdSchema>,
    List,
    Filters,
    Surface,
    TM
  >,
) => {
  const { collection, document, listQuery } = flatWire(options);
  return {
    group: resource(options.resource, {
      ...SHARED_FLAT_OPTIONS,
      endpoints: {
        list: { query: listQuery, success: collection },
        get: { query: Endpoint.FlatGetQuery, success: document },
        create: false,
        update: false,
        delete: false,
      },
    }),
    listQuery,
  };
};

// A flat group's write success: the document, or with `hiddenWrites` the
// document or the committed write (`Endpoint.WriteDocument`).
function writeSuccess<
  Hidden extends boolean,
  Document extends Schema.Top,
  Write extends Schema.Top,
>(
  options: { readonly hiddenWrites?: Hidden },
  document: Document,
  write: () => Write,
): Hidden extends true ? Write : Document;
// Erased: `Hidden` is the literal type of `hiddenWrites`, so the branch taken
// is the one the overload's conditional names.
function writeSuccess(
  options: { readonly hiddenWrites?: boolean },
  document: Schema.Top,
  write: () => Schema.Top,
): Schema.Top {
  return options.hiddenWrites === true ? write() : document;
}

/**
 * A flat CRUD `HttpApiGroup`: the five standard endpoints over one resource
 * definition, with the flat `Create<X>` / `Update<X>` command inputs as the
 * write payloads (registered under {@link FLAT_PAYLOAD_MEDIA_TYPE}),
 * `create` answering 201, `update` declaring the 409 (`ApiError.Conflict`)
 * an id mismatch answers, `delete` answering 204 with no body. With
 * `hiddenWrites: true`, `create` / `update` also admit the committed write's
 * identifier document (`Endpoint.WriteDocument`).
 *
 * Returns `{ group, listQuery }` — see {@link flatReadOnly} for why.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Group, Resource } from "@thomasfosterau/effect-jsonapi"
 * import { FlatQuery } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * const Person = Resource.make("people", { attributes: { name: Schema.NonEmptyString } })
 * const ListPeople = FlatQuery.listInput({ maxLimit: 100 }, { q: Schema.optionalKey(Schema.String) })
 * const CreatePerson = Schema.Struct({ name: Schema.NonEmptyString })
 * const UpdatePerson = Schema.Struct({ id: Person.Id, name: Schema.optionalKey(Schema.NonEmptyString) })
 *
 * const { group } = Group.flat({
 *   resource: Person,
 *   list: ListPeople,
 *   filters: ["q"],
 *   create: CreatePerson,
 *   update: UpdatePerson
 * })
 * console.log(Object.keys(group.endpoints))
 * // → [ "list", "get", "create", "update", "delete" ]
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export const flat = <
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  List extends Query.FlatListStruct,
  Create extends Schema.Top,
  Update extends Schema.Top,
  const Filters extends ReadonlyArray<Extract<keyof List["fields"], string>> = readonly [],
  Surface extends AnySurface = never,
  const Hidden extends boolean = false,
  TM extends Schema.Top = never,
  ResClientId extends false | ClientIdPresence = false,
>(
  options: FlatOptions<
    Parameter<Type, Attributes, Rels, Meta, IdSchema, ResClientId>,
    List,
    Filters,
    Surface,
    Create,
    Update,
    Hidden,
    TM
  >,
) => {
  const { collection, document, listQuery } = flatWire(options);
  // Only the writes widen: `get` keeps the full document, so a hidden
  // resource stays a 404 there.
  const success = writeSuccess(options, document, () =>
    Endpoint.WriteDocument<
      Parameter<Type, Attributes, Rels, Meta, IdSchema>,
      SurfaceIncluded<Surface>,
      TM
    >(options.resource, {
      ...definedMember("included", options.include?.included),
      ...definedMember("toManyMeta", options.toManyMeta),
    }),
  );
  const write = { payloadMediaType: FLAT_PAYLOAD_MEDIA_TYPE, success } as const;
  return {
    group: resource(options.resource, {
      ...SHARED_FLAT_OPTIONS,
      endpoints: {
        list: { query: listQuery, success: collection },
        get: { query: Endpoint.FlatGetQuery, success: document },
        create: { ...write, payload: options.create },
        update: { ...write, payload: options.update, error: [ApiError.Conflict] },
        delete: true,
      },
    }),
    listQuery,
  };
};

// ---------------------------------------------------------------------------
// The atomic operations derived from the write endpoints
// ---------------------------------------------------------------------------

/**
 * The atomic operations the write endpoints of `Groups` correspond to, as
 * each endpoint's {@link Endpoint.AtomicCorrespondence}: what
 * {@link operations} accepts.
 *
 * @since 0.27.0
 * @category type-level
 */
export type CorrespondenceOf<Groups> =
  HttpApiGroup.Endpoints<Groups> extends infer E
    ? E extends Endpoint.Corresponds<infer C>
      ? C extends Endpoint.AtomicCorrespondence
        ? C
        : never
      : never
    : never;

/**
 * The operation schema a correspondence names: `Atomic.AddOperation` for a
 * `create`, `Atomic.UpdateOperation` for an `update`,
 * `Atomic.RemoveOperation` for a `delete`, and the relationship's own
 * operation for a relationship write.
 *
 * @since 0.27.0
 * @category type-level
 */
export type OperationOf<C> = C extends {
  readonly op: infer Op;
  readonly resource: infer Res extends Any;
  readonly relationship: infer K extends string;
}
  ? K extends RelationshipName<Res>
    ? Atomic.RelationshipOperationsFor<Res, K, Res["relationships"][K]> extends infer Ops
      ? Op extends keyof Ops
        ? Ops[Op]
        : never
      : never
    : never
  : C extends {
        readonly op: "add";
        readonly resource: infer Res extends Any;
        readonly clientId: infer ClientId extends false | ClientIdPresence;
      }
    ? Atomic.AddOperation<Res, ClientId>
    : C extends { readonly op: "update"; readonly resource: infer Res extends Any }
      ? Atomic.UpdateOperation<Res>
      : C extends { readonly op: "remove"; readonly resource: infer Res extends Any }
        ? Atomic.RemoveOperation<Res>
        : never;

/**
 * The `atomic:operations` request document {@link operations} accepts:
 * exactly the operations in `Op`.
 *
 * @since 0.27.0
 * @category models
 */
export interface OperationsPayload<Op extends Schema.Top> extends Schema.Struct<{
  readonly "atomic:operations": Schema.$Array<Schema.Union<ReadonlyArray<Op>>>;
  readonly meta: Schema.optionalKey<typeof AnyMeta>;
  readonly jsonapi: Schema.optionalKey<typeof JsonApiObject>;
}> {}

/**
 * The errors the write endpoints of `Groups` that correspond to an atomic
 * operation declare: what {@link operations}' endpoint declares besides its
 * own `error`.
 *
 * @since 0.27.0
 * @category type-level
 */
export type CorrespondingErrors<Groups> =
  HttpApiGroup.Endpoints<Groups> extends infer E
    ? E extends Endpoint.Corresponds<infer C>
      ? C extends Endpoint.AtomicCorrespondence
        ? HttpApiEndpoint.Error<E>
        : never
      : never
    : never;

// The resources a set of correspondences names.
type ResourcesOf<C> = C extends { readonly resource: infer Res extends Any } ? Res : never;

// `operations`' options with every type parameter at its bound.
type ErasedOperationsOptions = Endpoint.OperationsOptions<
  string,
  `/${string}`,
  Endpoint.ErrorOption,
  Schema.Top,
  Idempotency.Option,
  Endpoint.Responses,
  Schema.Struct.Fields,
  Schema.Struct.Fields
>;

// The endpoints a group holds, with the annotations its type leaves out.
const endpointsOf = (group: HttpApiGroup.Constraint): ReadonlyArray<HttpApiEndpoint.Top> =>
  Array.filter(Record.values(group.endpoints), HttpApiEndpoint.isHttpApiEndpoint);

// One correspondence's key: two endpoints for the same operation (a write
// served under two paths) are one operation.
const keyOf = (kind: AtomicKind): string =>
  "relationship" in kind
    ? `${kind.resource.type}/${kind.relationship}/${kind.op}`
    : `${kind.resource.type}/${kind.op}`;

// The operation schema of one correspondence, as `OperationOf` names it.
const operationOf = (kind: AtomicKind): Schema.Top => {
  if ("relationship" in kind) {
    const operations: Record.ReadonlyRecord<
      string,
      Record.ReadonlyRecord<string, Schema.Top>
    > = Atomic.operationsFor(kind.resource).relationships;
    return Option.getOrThrowWith(
      Option.flatMap(Record.get(operations, kind.relationship), Record.get(kind.op)),
      () =>
        declarationError(
          `Group.operations: "${kind.resource.type}" has no "${kind.op}" operation on "${kind.relationship}"`,
        ),
    );
  }
  return Match.value(kind.op).pipe(
    Match.when("add", () =>
      Atomic.AddOperation(kind.resource, {
        clientId: kind.op === "add" ? kind.clientId : false,
      }),
    ),
    Match.when("update", (): Schema.Top => Atomic.UpdateOperation(kind.resource)),
    Match.when("remove", (): Schema.Top => Atomic.RemoveOperation(kind.resource)),
    Match.exhaustive,
  );
};

/**
 * The atomic operations group of an api whose atomic endpoint corresponds
 * 1:1 with its write endpoints: `POST /operations` (path configurable),
 * accepting in `atomic:operations` exactly the operations the given groups'
 * writes make one at a time:
 *
 * | Write endpoint | Atomic operation |
 * | --- | --- |
 * | `create` | `add`, with the same `clientId` |
 * | `update` | `update` |
 * | `delete` | `remove` |
 * | `updateRelationship` | the relationship's `update` |
 * | `addRelationship` | the relationship's `add` |
 * | `removeRelationship` | the relationship's `remove` |
 *
 * An endpoint counts by the `Endpoint.*` constructor that built it, so a
 * renamed or re-pathed write still corresponds. The endpoint declares the
 * errors of every write it corresponds to, besides its own `error`, and
 * takes {@link Endpoint.operations}' other options.
 *
 * Leave a write out with `atomic: false` on its constructor or in
 * {@link resource}'s config (`endpoints: { delete: { atomic: false } }`,
 * `relationships: { tags: { add: { atomic: false } } }`), and a whole
 * resource by leaving its group out. Without `Group.operations` the api has
 * no atomic endpoint; `Endpoint.operations(resources)` builds one that
 * accepts every operation of the given resources instead.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert"
 * import { Schema } from "effect"
 * import { HttpApi } from "effect/http-api"
 * import { Group, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Tag = Resource.make("tags", { attributes: { name: Schema.String } })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.String },
 *   relationships: { tags: Relationship.many(() => Tag) }
 * })
 *
 * const articles = Group.resource(Article, {
 *   endpoints: { delete: { atomic: false } },
 *   relationships: { tags: { remove: { atomic: false } } }
 * })
 *
 * // POST /operations accepts an `add` or `update` of an article and the
 * // `tags` relationship's `update` or `add`; a `remove` of either is a 400.
 * const operations = Group.operations([articles])
 * const Api = HttpApi.make("blog").add(articles).add(operations)
 *
 * strictEqual(operations.endpoints.operations.path, "/operations")
 * ```
 *
 * @since 0.27.0
 * @category constructors
 */
export function operations<
  const Groups extends Array.NonEmptyReadonlyArray<HttpApiGroup.Constraint>,
  const Errors extends Endpoint.ErrorOption = readonly [],
  const Name extends string = "operations",
  const Path extends `/${string}` = "/operations",
  DocMeta extends Schema.Top = typeof AnyMeta,
  const Idem extends Idempotency.Option = false,
  Success extends Endpoint.Responses = Atomic.ResultDocument<
    ResourcesOf<CorrespondenceOf<Groups[number]>>,
    DocMeta
  >,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
>(
  groups: Groups,
  options?: Endpoint.OperationsOptions<Name, Path, Errors, DocMeta, Idem, Success, Params, Headers>,
): HttpApiGroup.HttpApiGroup<
  "operations",
  Idempotency.Applied<
    HttpApiEndpoint.HttpApiEndpoint<
      Name,
      "POST",
      Path,
      InternalEndpoint.ToStringTreeCodec<Endpoint.ExtraParams<Params>>,
      never,
      Schema.toCodecJson<
        Schema.Struct<{
          readonly "atomic:operations": Schema.$Array<
            Schema.Union<readonly OperationOf<CorrespondenceOf<Groups[number]>>[]>
          >;
          readonly meta: Schema.optionalKey<typeof AnyMeta>;
          readonly jsonapi: Schema.optionalKey<typeof JsonApiObject>;
        }>
      >,
      InternalEndpoint.ToStringTreeCodec<Endpoint.HeadersWith<Idem, Headers>>,
      InternalEndpoint.ToSuccessCodec<Success>,
      InternalEndpoint.ToJsonCodec<CorrespondingErrors<Groups[number]> | Endpoint.Wires<Errors>>,
      Middleware.ContentNegotiation | Middleware.SchemaErrors
    >,
    Idem
  >
>;
// Erased: the overload names the payload, errors and resources the
// correspondences derive.
export function operations(
  groups: ReadonlyArray<HttpApiGroup.Constraint>,
  options?: ErasedOperationsOptions,
): HttpApiGroup.Constraint {
  const corresponding = Array.flatMap(groups, (group) =>
    Array.flatMap(
      endpointsOf(group),
      (endpoint): ReadonlyArray<{ readonly kind: AtomicOperation["Service"] }> =>
        Array.map(
          Array.fromOption(Context.getOption(endpoint.annotations, AtomicOperation)),
          (kind) => ({
            kind,
          }),
        ),
    ),
  );
  const kinds = Array.dedupeWith(
    Array.map(corresponding, ({ kind }) => kind),
    (left: AtomicKind, right: AtomicKind) => keyOf(left) === keyOf(right),
  );
  if (!Array.isReadonlyArrayNonEmpty(kinds)) {
    throw declarationError(
      "Group.operations: the groups declare no write endpoint with an atomic operation",
    );
  }
  // Relationship operations first: their refs carry a `relationship` member,
  // which a resource operation's ref forbids, so decoding is unambiguous.
  const relationshipKinds = Array.filter(kinds, (kind) => "relationship" in kind);
  const resourceKinds = Array.filter(kinds, (kind) => !("relationship" in kind));
  const payload = named(
    Schema.Struct({
      ...atomicMembers({
        operations: Schema.Array(
          Schema.Union(Array.map([...resourceKinds, ...relationshipKinds], operationOf)),
        ).check(Schema.isMinLength(1)),
      }),
      meta: Schema.optionalKey(AnyMeta),
      jsonapi: Schema.optionalKey(JsonApiObject),
    }),
    Option.some("AtomicRequestDocument"),
  );
  const derived = Array.flatMap(corresponding, ({ kind }) => kind.errors);
  const error = Array.dedupe([
    ...Array.ensure<Endpoint.ErrorClass>(options?.error ?? options?.errors ?? []),
    ...derived,
  ]);
  const resources = Array.dedupe(Array.map(kinds, (kind) => kind.resource));
  const { errors: _errors, ...rest } = options ?? {};
  return make("operations", Endpoint.operations(resources, { ...rest, error, payload }));
}
