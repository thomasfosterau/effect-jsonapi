/**
 * The document assembler: the seam every handler routes its JSON:API
 * document returns through.
 *
 * Operations load and shape a resource; the assembler owns everything
 * between that resource and the wire — the envelope, the per-viewer `meta`
 * (`canEdit` / `canDelete`), sparse-fieldset projection, `URL` → string link
 * coercion, pagination links, the `included` walk and the `jsonapi` member.
 * It is built on the `Handlers` builders (`Handlers.data`,
 * `Handlers.collection`, `Handlers.resolveIncluded`,
 * `Handlers.offsetPaginationLinks`) and adds the conventions three
 * consuming applications each restated on top of them.
 *
 * ## The include walk
 *
 * `include` paths are validated first (`Query.validateIncludePaths` — the
 * whole dotted path against `includable`, depth before membership), failing
 * `ApiError.UnsupportedIncludePath` / `UnsupportedIncludeDepth` before any
 * loader runs; the 400 carries `meta.includablePaths`, so a rejected
 * `?include=` is actionable rather than a dead end. The walk itself is
 * `Handlers.resolveIncluded` over a `Handlers.IncludeTargets` registry: one
 * loader call per distinct target type per level, for a single resource and
 * for a whole collection page alike, so a `get` and a `list` can never
 * disagree about what a ref resolves to and a page's walk is never N round
 * trips.
 *
 * A request carrying `include` always answers a compound document: the
 * `included` key is present, `[]` when nothing resolved or every candidate was
 * already primary data (JSON:API 1.1 §Fetching Includes). Without `include`
 * the key is absent unless members the caller resolved itself survive the
 * dedupe against the primary data.
 *
 * ## Capabilities
 *
 * `meta.canEdit` / `meta.canDelete` advertise what the viewer may do to a
 * resource, computed server-side per resource by a {@link CapabilitiesHook}.
 * The assembler is generic in the viewer — an application's session user,
 * `null` for anonymous, whatever its auth layer produces — and ships the
 * three rules the applications converged on: {@link roleCapabilities} (a
 * rung comparison), {@link ownedCapabilities} (the owner, or a moderator
 * acting for them) and {@link noCapabilities} (a family with no write
 * surface). No hook means no stamp: a family that publishes the pair passes
 * one. Members of `included` are stamped too; pass
 * `capabilitiesOnIncluded: false` to stamp the primary data only.
 *
 * @since 0.16.0
 */
import * as Record from "effect/Record";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Schema from "effect/Schema";
import type * as ApiError from "./ApiError.js";
import type * as Document from "./Document.js";
import * as Handlers from "./Handlers.js";
import { assign } from "./internal/define.js";
import { declarationError } from "./internal/errors.js";
import * as Query from "./Query.js";
import { definedMember, someMember, stampMeta } from "./internal/members.js";

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

/**
 * A resource identifier as it appears in relationship `data`.
 *
 * @since 0.16.0
 * @category models
 */
export interface Ref {
  readonly type: string;
  readonly id: string;
}

/**
 * A link value as an application builds it internally: a string, a `URL`,
 * or a link object whose `href` is either — every form coerces to a wire
 * string ({@link stringifyLinks}).
 *
 * @since 0.16.0
 * @category models
 */
export type LinkLike = string | URL | { readonly href: string | URL };

/**
 * A relationship object as the assembler reads it: `data` (resource linkage
 * — one identifier, an identifier array, or `null` for an empty to-one) plus
 * the optional link block and meta.
 *
 * @since 0.16.0
 * @category models
 */
export interface RelationshipObject {
  readonly data?: Schema.NullOr<Schema.Schema<Ref | ReadonlyArray<Ref>>>["Type"];
  readonly links?: { readonly related?: LinkLike; readonly self?: LinkLike };
  readonly meta?: Record.ReadonlyRecord<string, unknown>;
}

/**
 * The minimum shape every resource an application hands the assembler
 * exposes. Relationship values are `unknown` so a mapper's own relationship
 * types fit without a cast; the assembler reads them structurally
 * ({@link relationshipRefs}). The optional members are the wire's own: a
 * decoded resource (`Schema.optionalKey` members) assigns as it is, and a
 * caller leaves out a member it has no value for.
 *
 * @since 0.16.0
 * @category models
 */
export interface ResourceLike {
  readonly type: string;
  readonly id: string;
  readonly attributes: Record.ReadonlyRecord<string, unknown>;
  readonly relationships?: Record.ReadonlyRecord<string, unknown>;
  readonly links?: { readonly self?: LinkLike };
  readonly meta?: Record.ReadonlyRecord<string, unknown>;
}

/**
 * The **wire** form of a resource — what {@link stringifyLinks} produces:
 * `Document.Wire<Res>` (every `URL` a string) with `links.self` narrowed to a
 * plain string, since a link object's `href` is flattened too.
 *
 * @since 0.16.0
 * @category models
 */
export type WireResource<Res extends ResourceLike> = Document.Wire<Res> & {
  readonly links?: { readonly self?: string };
};

/**
 * The type of the `included` members a walk through `Targets` resolves to:
 * what the registry's loaders return (`Handlers.IncludeTargetResource`).
 * With no registry nothing is walked, so nothing can be included: `never`,
 * which is also what lets such a document (a write's, say) satisfy a success
 * schema whose `included` is an include surface's precise union. A
 * registry whose loaders' types aren't visible (annotated as
 * `Handlers.IncludeTargets` rather than checked with `satisfies`) gives the
 * loose {@link ResourceLike}.
 *
 * @since 0.22.0
 * @category type-level
 */
export type TargetsIncluded<Targets extends Handlers.IncludeTargets> = [Targets] extends [never]
  ? never
  : [Extract<Handlers.IncludeTargetResource<Targets>, ResourceLike>] extends [never]
    ? ResourceLike
    : Extract<Handlers.IncludeTargetResource<Targets>, ResourceLike>;

/**
 * The `jsonapi` member every assembled document carries.
 *
 * @since 0.16.0
 * @category constants
 */
export const JSONAPI_MEMBER = { version: "1.1" } as const;

/**
 * A single-resource document as {@link resource} assembles it, with the
 * `jsonapi` member always present. `I` is the `included` members' type:
 * {@link resource} sets it to what the include registry's loaders return
 * ({@link TargetsIncluded}) and the members the caller resolved itself, so a document is assignable to a success schema
 * whose `included` is the include surface's precise union. Written by
 * hand, it defaults to the loose {@link ResourceLike}.
 *
 * @since 0.16.0
 * @category models
 */
export interface ResourceDocument<Res extends ResourceLike, I extends ResourceLike = ResourceLike> {
  readonly data: WireResource<Res> & { readonly meta?: Record.ReadonlyRecord<string, unknown> };
  readonly included?: ReadonlyArray<WireResource<I>>;
  readonly links?: { readonly self?: string };
  readonly meta?: Record.ReadonlyRecord<string, unknown>;
  readonly jsonapi: typeof JSONAPI_MEMBER;
}

/**
 * A collection document as {@link collection} assembles it: the unpaged total
 * in `meta` (under `Total`, `totalCount` by default) and the five pagination
 * links always present.
 *
 * @since 0.16.0 (`Total` since 0.25.0)
 * @category models
 */
export interface CollectionDocument<
  Res extends ResourceLike,
  I extends ResourceLike = ResourceLike,
  Total extends string = "totalCount",
> {
  readonly data: ReadonlyArray<
    WireResource<Res> & { readonly meta?: Record.ReadonlyRecord<string, unknown> }
  >;
  readonly included?: ReadonlyArray<WireResource<I>>;
  readonly links: Handlers.LinksValue;
  readonly meta: { readonly [K in Total]: number } & Record.ReadonlyRecord<string, unknown>;
  readonly jsonapi: typeof JSONAPI_MEMBER;
}

/**
 * An unpaginated collection document as {@link unpaginatedCollection}
 * assembles it: the whole collection as `data`, with no page math — no
 * `meta.totalCount` and no `first` / `last` / `prev` / `next` links the
 * endpoint wouldn't honour.
 *
 * The top-level `links` member is the collection's own `self` link, and
 * `Self` is the type of the `self` option the document was assembled with:
 * `never` (the default — no `self` passed) means no `links` member at all,
 * and `string` means `links.self` is always present.
 *
 * The top-level `meta` member is the caller's own document-level metadata,
 * passed through as given, and `M` is the type of the `meta` option, decided
 * the same way: `never` (the default — no `meta` passed) means no `meta`
 * member at all, and an object type means `meta` is that type and always
 * present.
 *
 * @since 0.17.0
 * @category models
 */
export type UnpaginatedCollectionDocument<
  Res extends ResourceLike,
  Self extends string = never,
  M extends Handlers.MetaValue = never,
  I extends ResourceLike = ResourceLike,
> = {
  readonly data: ReadonlyArray<WireResource<Res> & { readonly meta?: Handlers.MetaValue }>;
  readonly included?: ReadonlyArray<WireResource<I>>;
  readonly jsonapi: typeof JSONAPI_MEMBER;
} & ([Self] extends [never] ? unknown : { readonly links: { readonly self: string } }) &
  ([M] extends [never] ? unknown : { readonly meta: M });

/**
 * A §8.4 relationship document as {@link relationship} assembles it: the
 * linkage as `data`, the caller's extras (never the parent) as `included`.
 *
 * @since 0.16.0
 * @category models
 */
export interface RelationshipDocument<Res extends ResourceLike, I extends ResourceLike = Res> {
  readonly data: Schema.NullOr<Schema.Schema<Ref | ReadonlyArray<Ref>>>["Type"];
  readonly included: ReadonlyArray<WireResource<I>>;
  readonly links?: { readonly related: string };
  readonly jsonapi: typeof JSONAPI_MEMBER;
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

/**
 * Per-resource capability computation: given the resource being emitted and
 * the viewer exactly as the assembler was given it (an application's session
 * user, `null` for anonymous, `undefined` when none was passed), returns the
 * `meta` members that advertise what the viewer may do to it. Reserved
 * members are `canEdit` and `canDelete`. Always computed server-side, never
 * client-guessed.
 *
 * @since 0.16.0
 * @category models
 */
export type CapabilitiesHook<V = unknown> = (
  resource: ResourceLike,
  viewer: V,
) => Record.ReadonlyRecord<string, unknown>;

/**
 * The `meta` member names a capability rule writes. Each defaults to its key
 * (`canEdit`, `canDelete`); rename them to match an api's own conventions,
 * e.g. `{ canEdit: "editable", canDelete: "deletable" }`.
 *
 * @since 0.25.0
 * @category models
 */
export interface CapabilityNames {
  readonly canEdit?: string;
  readonly canDelete?: string;
}

const capabilityMeta = (
  write: boolean,
  names: CapabilityNames = {},
): Record.ReadonlyRecord<string, boolean> => ({
  [names.canEdit ?? "canEdit"]: write,
  [names.canDelete ?? "canDelete"]: write,
});

/**
 * The capability rule of a family whose writes gate on a role rung:
 * `canEdit` / `canDelete` are whatever `canWrite(viewer)` answers — pass the
 * same predicate the family's write operations guard with, so moving a
 * capability between rungs moves the meta with it. `names` renames the two
 * members ({@link CapabilityNames}).
 *
 * @example
 * ```ts
 * import { Assemble } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * interface User { readonly id: string; readonly role: "user" | "admin" }
 * const adminOnly = Assemble.roleCapabilities((viewer?: User) => viewer?.role === "admin")
 *
 * const person = { type: "people", id: "1", attributes: {} }
 * console.log(adminOnly(person, { id: "9", role: "admin" }), adminOnly(person, undefined))
 * // → { canEdit: true, canDelete: true } { canEdit: false, canDelete: false }
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export const roleCapabilities =
  <V>(canWrite: (viewer: V) => boolean, names?: CapabilityNames): CapabilitiesHook<V> =>
  (_resource, viewer) =>
    capabilityMeta(canWrite(viewer), names);

/**
 * Options of {@link ownedCapabilities}.
 *
 * @since 0.16.0
 * @category models
 */
export interface OwnedCapabilitiesOptions<V> {
  /** The viewer's id, or `Option.none()` for an anonymous viewer. */
  readonly viewerId: (viewer: V) => Option.Option<string>;
  /** Whether the viewer may act on any owner's behalf (a moderator rung). Defaults to never. */
  readonly canModerate?: (viewer: V) => boolean;
  /** The relationship the owner rides on. Defaults to `"owner"`. */
  readonly relationship?: string;
  /**
   * The member names written, `canEdit` / `canDelete` by default.
   *
   * @since 0.25.0
   */
  readonly names?: CapabilityNames;
}

/**
 * The capability rule of an **owned** resource: the owner may edit and
 * delete their own row, and so may a viewer `canModerate` admits — the
 * `requireOwnerOrRole` gate a write path applies, restated as `meta`. The
 * owner is read off the resource's `owner` relationship (or `relationship`);
 * a resource without one advertises nothing an anonymous or stranger viewer
 * could act on.
 *
 * @example
 * ```ts
 * import { Assemble } from "@thomasfosterau/effect-jsonapi/skeleton"
 * import * as Option from "effect/Option"
 *
 * interface User { readonly id: string; readonly role: "user" | "moderator" }
 * const owned = Assemble.ownedCapabilities({
 *   viewerId: (viewer?: User) => Option.fromUndefinedOr(viewer?.id),
 *   canModerate: (viewer) => viewer?.role === "moderator"
 * })
 * const garden = {
 *   type: "gardens", id: "1", attributes: {},
 *   relationships: { owner: { data: { type: "users", id: "9" } } }
 * }
 * console.log(owned(garden, { id: "9", role: "user" }), owned(garden, { id: "2", role: "user" }))
 * // → { canEdit: true, canDelete: true } { canEdit: false, canDelete: false }
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export const ownedCapabilities =
  <V>(options: OwnedCapabilitiesOptions<V>): CapabilitiesHook<V> =>
  (resource, viewer) => {
    const ownerId = relationshipRefs(resource, options.relationship ?? "owner")[0]?.id;
    const isOwner = ownerId !== undefined && Option.contains(options.viewerId(viewer), ownerId);
    return capabilityMeta(isOwner || (options.canModerate?.(viewer) ?? false), options.names);
  };

/**
 * The opt-out for a family that has **no write surface for the pair to
 * describe**: the merged meta stays empty, and the assembler then omits the
 * member entirely rather than shipping a permanently-false constant. Not a
 * general escape hatch — any family with a write endpoint publishes the pair.
 *
 * @since 0.16.0
 * @category constants
 */
export const noCapabilities: CapabilitiesHook = () => ({});

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/**
 * The maximum `?include=` depth by default. §7.1 leaves the bound
 * implementation-defined; three levels covers compound-document needs
 * without enabling unbounded relationship walks.
 *
 * @since 0.16.0
 * @category constants
 */
export const MAX_INCLUDE_DEPTH = 3;

/**
 * Options accepted by every assembler entry point.
 *
 * @since 0.16.0
 * @category models
 */
export interface Options<V = unknown, Targets extends Handlers.IncludeTargets = never> {
  /**
   * The current request's viewer, as the application's auth layer produced it.
   * It alone sets `V`: omitted, `capabilities` is handed `undefined`, so its
   * viewer parameter must accept that.
   */
  readonly viewer?: V;
  /**
   * Sparse fieldsets keyed by resource `type` to the field names —
   * attributes and relationships — the caller wants. Missing means the
   * full resource; an empty set, no fields. A relationship a set excludes is
   * exempt from the full-linkage check (`Handlers.project`).
   */
  readonly fields?: Handlers.Fields;
  /**
   * The requested `?include=` paths (JSON:API §7.1 dot paths), or `undefined`
   * when the request carried no `include`. Presence is the signal: any array,
   * even the `[]` a bare `?include=` decodes to, answers with the `included`
   * key.
   */
  readonly include?: ReadonlyArray<string>;
  /**
   * The legal include paths — anything else fails
   * `ApiError.UnsupportedIncludePath`, which publishes this set as
   * `meta.includablePaths`. Required whenever `include` is non-empty.
   */
  readonly includable?: ReadonlyArray<string>;
  /**
   * The registry the walk loads through, keyed by target type
   * (`Handlers.IncludeTargets`). Omit it and no walk runs — `include` is
   * validated, and `included` holds only what the caller resolved itself: a
   * request carrying `include` always gets the key, empty when nothing remains (JSON:API 1.1 §Fetching Includes).
   */
  readonly targets?: Targets;
  /** The maximum number of hops. Defaults to {@link MAX_INCLUDE_DEPTH}. */
  readonly depth?: number;
  /** How many loader calls of one level may run at once. Defaults to unbounded. */
  readonly concurrency?: number | "unbounded";
  /**
   * The capability rule stamped onto every emitted resource — primary and
   * included alike, keyed by resource rather than by handler, so a compound
   * document mixing families stamps each member honestly. Omit for no stamp.
   */
  readonly capabilities?: CapabilitiesHook<NoInfer<V>>;
  /**
   * Whether `included` members are stamped with the {@link capabilities}
   * rule too. Defaults to `true` — every emitted resource, primary and
   * included alike. `false` stamps the primary data only; `included` members
   * carry no capability `meta`. A relationship document's primary data is
   * linkage, which carries no `meta`, so there `false` stamps nothing.
   *
   * @since 0.22.0
   * @category models
   */
  readonly capabilitiesOnIncluded?: boolean;
}

/**
 * {@link collection}'s options: the shared {@link Options} plus compound
 * members the caller already resolved (every one must be reachable from the
 * primary data through resource linkage — directly, or through other
 * included members; the full-linkage check raises otherwise).
 *
 * @since 0.16.0
 * @category models
 */
export interface CollectionOptions<
  V = undefined,
  Targets extends Handlers.IncludeTargets = never,
  X extends ResourceLike = never,
> extends Options<V, Targets> {
  /** Members the caller already resolved; `X` is their type, part of the document's `included` type. */
  readonly included?: ReadonlyArray<X>;
}

/**
 * {@link resource}'s options: the same as a collection's, `included` for the
 * members the caller already resolved among them.
 *
 * @since 0.37.0
 * @category models
 */
export type ResourceOptions<
  V = undefined,
  Targets extends Handlers.IncludeTargets = never,
  X extends ResourceLike = never,
> = CollectionOptions<V, Targets, X>;

/**
 * {@link unpaginatedCollection}'s options: {@link CollectionOptions} plus the
 * collection's own `self` link, the request query it carries and the
 * document's top-level `meta`. `Self` is the type of `self` as passed, and
 * decides whether the document type has a `links` member; `M` is the type of
 * `meta` as passed, and decides whether it has a `meta` member
 * ({@link UnpaginatedCollectionDocument}).
 *
 * `Self` and `M` are decided from a concrete type, so a caller forwarding its
 * own generic parameter (`<S extends string>(self: S) => …`) widens it at the
 * call site — `self: self as string`, and likewise `meta` to its object type
 * — otherwise `query` is rejected and `links` / `meta` stay unresolved. A
 * `self` or `meta` the caller may not have is passed only when it is defined:
 * the option takes no explicit `undefined`.
 *
 * @since 0.17.0
 * @category models
 */
export interface UnpaginatedCollectionOptions<
  V = undefined,
  Targets extends Handlers.IncludeTargets = never,
  Self extends string = never,
  M extends Handlers.MetaValue = never,
  X extends ResourceLike = never,
> extends CollectionOptions<V, Targets, X> {
  /**
   * The collection's own absolute URL, emitted as the document's
   * `links.self`. Supplied by the handler, as {@link Pagination.baseUrl} is,
   * so the assembler stays request-agnostic. Omit it and the document has no
   * `links` member.
   */
  readonly self?: Self;
  /**
   * The rest of the request's query as canonical wire pairs
   * (`Query.canonicalPairs(listQuery)(query)`) — `?include=`, each
   * `?filter[…]=`, `?sort=` — appended to `links.self` and serialised
   * canonically, as the pagination links of a {@link collection} carry
   * theirs, so `self` names the request the document answers. It rides on
   * `self`: a call with no `self` can't pass it.
   */
  readonly query?: [Self] extends [never] ? never : ReadonlyArray<Query.Pair>;
  /**
   * The document's top-level `meta` — document-level metadata that isn't
   * page math: a generation timestamp, a cache hint, an application-specific
   * summary — emitted as given. Omit it and the
   * document has no `meta` member. `totalCount` is not special-cased: one
   * passed here is emitted verbatim and, with a `self`, makes the document
   * structurally assignable to {@link CollectionDocument} — a caller that
   * wants a paginated total wants {@link collection} and its page math.
   *
   * `M` is inferred `const`, as on `Handlers.collection`: the document emits
   * this very value, so an object literal keeps its literal type. Its
   * constraint is `Handlers.MetaValue`, which a value typed by an `interface`
   * without an index signature doesn't satisfy (as on `Handlers.collection`):
   * spread it (`{ ...stamp }`) or declare its type with a `type` alias.
   */
  readonly meta?: M;
}

/**
 * The page math of a {@link collection}.
 *
 * @since 0.16.0
 * @category models
 */
export interface Pagination<Total extends string = "totalCount"> {
  /** The unpaged total — `meta.totalCount`, or the member `totalCountName` names. */
  readonly totalCount: number;
  /**
   * The `meta` member the unpaged total is written to. Defaults to
   * `totalCount`.
   *
   * @since 0.25.0
   */
  readonly totalCountName?: Total;
  readonly offset: number;
  readonly limit: number;
  /**
   * The absolute base URL the pagination links are built under. Supplied by
   * the handler, so the assembler stays request-agnostic.
   */
  readonly baseUrl: string;
  /**
   * The rest of the request's query as canonical wire pairs
   * (`Query.canonicalPairs(listQuery)(query)`) — `?include=`, each
   * `?filter[…]=`, `?sort=` — carried into every link so `next` is the *same*
   * query on the next page rather than an unfiltered, un-included one. Each
   * link's own `page[*]` cursor replaces the pairs' rather than appending.
   */
  readonly query?: ReadonlyArray<Query.Pair>;
  /**
   * The total the offset pagination links are computed from — `last`, and
   * whether `next` exists. Defaults to {@link Pagination.totalCount}; set it
   * when the reported `meta.totalCount` is not what can be paged (a search
   * engine's capped window, or an estimate). `meta.totalCount` is always
   * `totalCount`, whatever `linkTotal` is.
   *
   * @since 0.22.0
   */
  readonly linkTotal?: number;
  /**
   * When `true`, `links.last` is omitted (the key is absent, not `null`)
   * because the last page is not known. `self` / `first` / `prev` / `next`
   * stay exact, computed from {@link Pagination.linkTotal}. Defaults to
   * `false`.
   *
   * @since 0.22.0
   */
  readonly lastUnknown?: boolean;
}

// ---------------------------------------------------------------------------
// Value helpers
// ---------------------------------------------------------------------------

/** A resource identifier: string `type` and `id`. */
const isRef = <A>(input: A): input is A & Ref =>
  Predicate.hasProperty(input, "type") &&
  Predicate.hasProperty(input, "id") &&
  Predicate.isString(input.type) &&
  Predicate.isString(input.id);

/** Resource linkage: `null`, one identifier or an identifier array. */
const isLinkage = <A>(input: A): input is A & Exclude<RelationshipObject["data"], undefined> =>
  input === null || isRef(input) || (globalThis.Array.isArray(input) && input.every(isRef));

/** A value {@link toLinkString} accepts. */
const isLinkLike = <A>(input: A): input is A & LinkLike =>
  Predicate.isString(input) ||
  input instanceof URL ||
  (Predicate.hasProperty(input, "href") &&
    (Predicate.isString(input.href) || input.href instanceof URL));

/** A relationship value whose `links` members are wire strings. */
interface LinkedRelationship {
  readonly links: Record.ReadonlyRecord<string, unknown>;
}

const toLinkString = (value: LinkLike): string => {
  if (Predicate.isString(value)) return value;
  if (value instanceof URL) return value.href;
  return Predicate.isString(value.href) ? value.href : value.href.href;
};

/**
 * Reads a `relationships[key]` value as a relationship object. Bare
 * identifier shapes (`{ type, id }`, an identifier array) are tolerated.
 */
const readRelationship = (
  resource: ResourceLike,
  key: string,
): Option.Option<RelationshipObject> => {
  const value = resource.relationships?.[key];
  if (!Predicate.isObjectKeyword(value) || Predicate.isFunction(value)) return Option.none();
  if (globalThis.Array.isArray(value)) return Option.some({ data: Array.filter(value, isRef) });
  if (Predicate.hasProperty(value, "data")) {
    // Only the members the assembler reads are kept: valid linkage, and a
    // `related` link it can stringify.
    const links = Predicate.hasProperty(value, "links") ? value.links : undefined;
    const related =
      Predicate.hasProperty(links, "related") && isLinkLike(links.related)
        ? links.related
        : undefined;
    return Option.some({
      ...definedMember("data", isLinkage(value.data) ? value.data : undefined),
      ...definedMember("links", related === undefined ? undefined : { related }),
    });
  }
  return isRef(value) ? Option.some({ data: value }) : Option.none();
};

/**
 * The resource identifiers a resource's relationship `data` carries, in
 * declaration order — empty when the relationship is absent or its linkage
 * is `null` / `[]`. Bare identifier shapes are read too.
 *
 * @example
 * ```ts
 * import { Assemble } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * const contest = {
 *   type: "contests", id: "1", attributes: {},
 *   relationships: {
 *     election: { data: { type: "elections", id: "e1" } },
 *     candidates: { data: [{ type: "candidates", id: "c1" }, { type: "candidates", id: "c2" }] },
 *     polity: { data: null }
 *   }
 * }
 * console.log(Assemble.relationshipRefs(contest, "candidates").map((ref) => ref.id))
 * // → [ "c1", "c2" ]
 * console.log(Assemble.relationshipRefs(contest, "polity"), Assemble.relationshipRefs(contest, "missing"))
 * // → [] []
 * ```
 *
 * @since 0.16.0
 * @category utils
 */
export const relationshipRefs = (resource: ResourceLike, key: string): ReadonlyArray<Ref> => {
  return Option.match(
    Option.flatMapNullishOr(readRelationship(resource, key), ({ data }) => data),
    {
      onNone: () => [],
      onSome: (data) => Array.ensure(data),
    },
  );
};

/** A relationship object's link block with every member a wire string. */
const wireRelationshipLinks = <A>(value: A): A | LinkedRelationship => {
  if (!Predicate.hasProperty(value, "links") || !Predicate.isObject(value.links)) return value;
  const links = value.links;
  return {
    ...value,
    links: {
      ...links,
      ...definedMember(
        "related",
        Predicate.hasProperty(links, "related") && isLinkLike(links.related)
          ? toLinkString(links.related)
          : undefined,
      ),
      ...definedMember(
        "self",
        Predicate.hasProperty(links, "self") && isLinkLike(links.self)
          ? toLinkString(links.self)
          : undefined,
      ),
    },
  };
};

/**
 * `resource` with its `links.self` and every relationship's `links.related`
 * / `links.self` coerced to a wire string — "URL internal, string on the
 * wire". Attributes and relationship `data` are untouched. Applied to every
 * resource the assembler emits, so no raw `URL` reaches the serialiser.
 *
 * @example
 * ```ts
 * import { Assemble } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * const wired = Assemble.stringifyLinks({
 *   type: "people", id: "1", attributes: {},
 *   relationships: { home: { data: null, links: { related: new URL("https://example.test/people/1/home") } } },
 *   links: { self: new URL("https://example.test/people/1") }
 * })
 * console.log(wired.links?.self)
 * // → https://example.test/people/1
 * ```
 *
 * @since 0.16.0
 * @category utils
 */
export function stringifyLinks<Res extends ResourceLike>(resource: Res): WireResource<Res>;
// The implementation is typed over the erased `ResourceLike`: the value differs
// from `Res` only in the link fields it coerces, which `Document.Wire` mirrors at
// the type level.
export function stringifyLinks(resource: ResourceLike): ResourceLike {
  const self = resource.links?.self;
  const relationships = resource.relationships;
  const out: ResourceLike = {
    ...resource,
    ...definedMember(
      "links",
      self === undefined ? undefined : { ...resource.links, self: toLinkString(self) },
    ),
    ...definedMember(
      "relationships",
      relationships === undefined
        ? undefined
        : Record.fromEntries(
            Record.toEntries(relationships).map(([key, value]) => [
              key,
              // A value without a `links` object (a bare identifier, an
              // identifier array) comes back as it was.
              wireRelationshipLinks(value),
            ]),
          ),
    ),
  };
  return out;
}

/**
 * A value in wire form: a JSON value (effect's `Schema.Json`), whose leaves
 * may include one JSON has no spelling for (`undefined`, a `bigint`, a
 * `symbol`, a function) — passed through untouched by {@link toWireValue} for
 * the serialiser to judge.
 */
type WireValue =
  | Schema.Json
  | Schema.Union<readonly [Schema.Undefined, Schema.BigInt, Schema.Symbol]>["Type"]
  | Function
  | ReadonlyArray<WireValue>
  | { readonly [key: string]: WireValue };

/** A non-object leaf {@link WireValue} admits. */
const isWireLeaf = <A>(value: A): value is A & WireValue =>
  value === null ||
  value === undefined ||
  Predicate.isString(value) ||
  Predicate.isNumber(value) ||
  Predicate.isBoolean(value) ||
  Predicate.isBigInt(value) ||
  Predicate.isSymbol(value) ||
  Predicate.isFunction(value);

// Any member of a structurally-open resource: the walk decodes nothing.
const toWireValue = (value: ResourceLike["attributes"][string]): WireValue => {
  if (value instanceof Date) return value.toISOString();
  if (value instanceof URL) return value.href;
  if (globalThis.Array.isArray(value)) {
    return value.map((entry) => (entry === undefined ? null : toWireValue(entry)));
  }
  if (Predicate.isObject(value)) {
    const toJson = Predicate.hasProperty(value, "toJSON") ? value.toJSON : undefined;
    if (Predicate.isFunction(toJson)) return toWireValue(toJson.call(value));
    const out: { [key: string]: WireValue } = {};
    Array.forEach(Record.toEntries(value), ([key, entry]) => {
      // An own `__proto__` member (as `JSON.parse` gives) stays a member.
      if (entry !== undefined) assign(out, key, toWireValue(entry));
    });
    return out;
  }
  // What is left is not an object: a JSON primitive or one of the leaves
  // `WireValue` names, so the fallback is unreachable.
  return isWireLeaf(value) ? value : null;
};

/**
 * Deep-coerces runtime-only values to their wire form — `Date` → ISO string,
 * `URL` → href, an explicitly-`undefined` member dropped, an `undefined`
 * array element `null`, a `toJSON` honoured — mirroring `JSON.stringify`'s
 * value semantics without serialising. Every member is copied as an own
 * property, so one keyed `__proto__` (as `JSON.parse` gives) stays a member.
 *
 * Needed for a document whose members cross into a structurally-open
 * (`Schema.Unknown` / open `Record`) response schema: the response encoder
 * runs every JSON success schema through `Schema.toCodecJson`, which makes
 * `Unknown` a strict "already JSON" codec on encode — a raw `Date` under it
 * fails with a bodyless 400. A typed resource schema launders dates through
 * its own codec and never needs this.
 *
 * @example
 * ```ts
 * import { Assemble } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * console.log(Assemble.toWireSafeResource({
 *   type: "t", id: "1",
 *   attributes: { at: new Date("2026-01-01T00:00:00Z"), gone: undefined, list: [undefined, 1] }
 * }).attributes)
 * // → { at: "2026-01-01T00:00:00.000Z", list: [ null, 1 ] }
 * ```
 *
 * @since 0.16.0
 * @category utils
 */
export function toWireSafeResource<Res extends ResourceLike>(resource: Res): Res;
// SAFETY (the implementation signature): the walk keeps every member of the
// resource, coercing only the runtime-only leaves above; the overload promises
// `Res` by design, since the response encoder reads the coerced members as their
// own wire forms.
export function toWireSafeResource(resource: ResourceLike): WireValue {
  return toWireValue(resource);
}

// ---------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------

/**
 * A resource as a capability hook reads it. Every resource the assembler
 * emits came in as a `ResourceLike`, but a registry loader's may omit
 * `attributes`, which the hook then sees as empty.
 */
const resourceLike = (resource: Handlers.ResourceIdentifierValue): ResourceLike =>
  hasAttributes(resource) ? resource : { ...resource, attributes: {} };

const hasAttributes = <A>(
  resource: A,
): resource is A & { readonly attributes: Record.ReadonlyRecord<string, unknown> } =>
  Predicate.hasProperty(resource, "attributes") && Predicate.isReadonlyObject(resource.attributes);

/** The resource-level transform every emitted resource goes through. */
const onResourceFor = (
  options: Pick<
    Options<unknown, Handlers.IncludeTargets>,
    "capabilities" | "capabilitiesOnIncluded" | "viewer" | "fields"
  >,
  primary: ReadonlyArray<ResourceLike>,
) => {
  // With `capabilitiesOnIncluded: false` only the primary data is stamped. The
  // one transform shapes both slots, so primary membership is by `(type, id)`;
  // a resource that is both is shaped once, for the primary slot.
  const primaryKeys =
    options.capabilitiesOnIncluded === false
      ? HashSet.fromIterable(primary.map((result) => `${result.type}\0${result.id}`))
      : undefined;
  // `Handlers.withMeta`'s stamp, called directly: its `Option`-returning
  // compute would allocate a `Some` per stamped resource.
  const stamp = Handlers.transform<Handlers.WithMetaLambda<Handlers.MetaValue>>((resource) =>
    stampMeta(
      resource,
      options.capabilities === undefined ||
        (primaryKeys !== undefined && !HashSet.has(primaryKeys, `${resource.type}\0${resource.id}`))
        ? undefined
        : // The viewer is handed to the hook exactly as it was given: an
          // omitted option is `undefined`, which `V` then admits.
          options.capabilities(resourceLike(resource), options.viewer),
    ),
  );
  return Handlers.compose(stamp, Handlers.project(options.fields));
};

// `ResourceLike`'s `relationships` values widen to `unknown`, which the
// builders' stricter `ResourceValue` rejects; the builders read only `type`,
// `id` and each relationship's `data`, checked here.
const isResourceValue = <A extends ResourceLike>(
  resource: A,
): resource is A & Handlers.ResourceValue =>
  resource.relationships === undefined ||
  Array.every(
    Record.values(resource.relationships),
    (value) =>
      Predicate.isObjectOrArray(value) &&
      (!Predicate.hasProperty(value, "data") || value.data === undefined || isLinkage(value.data)),
  );

const asValue = (resource: ResourceLike): Handlers.ResourceValue => {
  if (isResourceValue(resource)) return resource;
  throw declarationError(
    `Assemble: a relationship of the "${resource.type}" resource "${resource.id}" is not an object with resource linkage \`data\``,
  );
};

/** Any document the assembler builds, as its erased implementations type it. */
interface AssembledDocument {
  readonly data: unknown;
  readonly jsonapi: typeof JSONAPI_MEMBER;
}

/** A relationship document, as {@link relationship}'s implementation types it. */
interface AssembledRelationshipDocument extends AssembledDocument {
  readonly included: ReadonlyArray<Handlers.ResourceIdentifierValue>;
}

/**
 * Validates the requested paths, then walks them. `None` means the
 * request carried no `include`, and only that: a request that did — even a
 * bare `?include=`, which decodes to `[]` — gets an array, `[]` when there is
 * no registry to walk through or no path to walk, so the document keeps its
 * `included` key (§Fetching Includes).
 */
function walk<V, Targets extends Handlers.IncludeTargets>(
  primary: ReadonlyArray<ResourceLike>,
  options: Options<V, Targets>,
): Effect.Effect<
  Option.Option<ReadonlyArray<ResourceLike>>,
  | ApiError.UnsupportedIncludeDepth
  | ApiError.UnsupportedIncludePath
  | Handlers.IncludeTargetError<Targets>,
  Handlers.IncludeTargetServices<Targets>
>;
// The implementation is typed over the erased registry: what it resolves are the
// loaders' resources, which `Targets` types as the caller's own.
function walk<E, R>(
  primary: ReadonlyArray<ResourceLike>,
  options: Options<unknown, Handlers.IncludeTargets<E, R>>,
): Effect.Effect<
  Option.Option<ReadonlyArray<Handlers.ResourceIdentifierValue>>,
  IncludeError | E,
  R
> {
  const include = options.include;
  if (include === undefined) return Effect.succeedNone;
  const depth = options.depth ?? MAX_INCLUDE_DEPTH;
  return Query.validateIncludePaths(include, {
    includable: options.includable ?? [],
    maxDepth: depth,
  }).pipe(
    Effect.flatMap(() =>
      options.targets === undefined
        ? Effect.succeedSome([])
        : Handlers.resolveIncluded(primary.map(asValue), Option.some(include), options.targets, {
            depth,
            ...definedMember("concurrency", options.concurrency),
          }),
    ),
  );
}

/**
 * The failures an assembler's include walk can raise, beyond the target
 * registry's own.
 *
 * @since 0.16.0
 * @category models
 */
export type IncludeError = ApiError.UnsupportedIncludeDepth | ApiError.UnsupportedIncludePath;

// A document answering a request that carried no `include` keeps `included`
// only when something is in it: the caller may have resolved no members of
// its own, or only members that are primary data, which the builders' dedupe
// then drops, leaving their empty array.
const withoutEmptyIncluded = <T extends { readonly included?: ReadonlyArray<unknown> }>(
  document: T,
): Omit<T, "included"> | T => {
  if (document.included === undefined || Array.isReadonlyArrayNonEmpty(document.included))
    return document;
  const { included: _included, ...rest } = document;
  return rest;
};

// The members of `included` before the builders' dedupe: the caller's own, then
// the walk's (`Some` exactly when the request carried `include`).
const includedMembers = (
  options: { readonly included?: ReadonlyArray<ResourceLike> },
  resolved: Option.Option<ReadonlyArray<ResourceLike>>,
): ReadonlyArray<Handlers.ResourceValue> =>
  [...(options.included ?? []), ...Option.getOrElse(resolved, () => [])].map((result) =>
    asValue(stringifyLinks(result)),
  );

/**
 * Assembles a JSON:API document around a single primary resource: capability
 * `meta` stamped, links stringified, sparse fieldsets projected, the
 * requested `include` paths validated and walked (when `targets` is given)
 * into `included`, the `jsonapi` member set. Members the caller resolved
 * itself (`included`) are emitted alongside.
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { Handlers } from "@thomasfosterau/effect-jsonapi"
 * import { Assemble } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * const person = {
 *   type: "people", id: "1", attributes: { name: "Ada" },
 *   relationships: { birthPlace: { data: { type: "places", id: "p1" } } },
 *   links: { self: new URL("https://example.test/people/1") }
 * }
 * const places: Handlers.IncludeTarget = (ids) =>
 *   Effect.succeed(ids.map((id) => ({ type: "places", id, attributes: { name: "London" } })))
 * const document = Effect.runSync(Assemble.resource(person, {
 *   viewer: { admin: true },
 *   capabilities: Assemble.roleCapabilities((viewer?: { admin: boolean }) => viewer?.admin === true),
 *   include: ["birthPlace"],
 *   includable: ["birthPlace"],
 *   targets: { places }
 * }))
 * console.log(document.data.links?.self, document.data.meta, document.included?.length)
 * // → https://example.test/people/1 { canEdit: true, canDelete: true } 1
 * ```
 *
 * @since 0.16.0 (`included` since 0.37.0)
 * @category constructors
 */
export function resource<
  Res extends ResourceLike,
  V = undefined,
  Targets extends Handlers.IncludeTargets = never,
  X extends ResourceLike = never,
>(
  resource: Res,
  options?: ResourceOptions<V, Targets, X>,
): Effect.Effect<
  ResourceDocument<Res, TargetsIncluded<Targets> | X>,
  IncludeError | Handlers.IncludeTargetError<Targets>,
  Handlers.IncludeTargetServices<Targets>
>;
// The implementation is typed over the erased resource and registry: the document
// is the wired, stamped resource, its `included` and the `jsonapi` member,
// which `ResourceDocument` spells.
export function resource<E, R>(
  resource: ResourceLike,
  options: ResourceOptions<unknown, Handlers.IncludeTargets<E, R>, ResourceLike> = {},
): Effect.Effect<AssembledDocument, IncludeError | E, R> {
  const wired = stringifyLinks(resource);
  return walk([wired], options).pipe(
    Effect.map((resolved) => {
      const built = Handlers.data(asValue(wired), {
        ...definedMember("self", wired.links?.self),
        included: includedMembers(options, resolved),
        onResource: onResourceFor(options, [wired]),
      });
      return {
        ...(Option.isSome(resolved) ? built : withoutEmptyIncluded(built)),
        jsonapi: JSONAPI_MEMBER,
      };
    }),
  );
}

/** The top-level members a collection document adds to its builder's. */
interface CollectionTop {
  readonly meta?: Handlers.MetaValue;
  readonly links?: Handlers.LinksValue;
  readonly self?: string;
  readonly query?: ReadonlyArray<Query.Pair>;
}

/**
 * The shared body of {@link collection} and {@link unpaginatedCollection}:
 * link coercion, the batched walk, the caller's pre-resolved `included`, the
 * per-resource transform and the `jsonapi` member. `top` is the only thing
 * the two differ by — the pagination `meta` / `links`, or the collection's
 * own `self` (with the query it carries) and the caller's own `meta`, or
 * nothing — and the document type `D` that difference produces.
 */
function assembleCollection<D, V, Targets extends Handlers.IncludeTargets, X extends ResourceLike>(
  resources: ReadonlyArray<ResourceLike>,
  options: CollectionOptions<V, Targets, X>,
  top: CollectionTop,
): Effect.Effect<
  D,
  IncludeError | Handlers.IncludeTargetError<Targets>,
  Handlers.IncludeTargetServices<Targets>
>;
// The implementation is typed over the erased document and registry; see the
// `D` its callers declare.
function assembleCollection<E, R>(
  resources: ReadonlyArray<ResourceLike>,
  options: CollectionOptions<unknown, Handlers.IncludeTargets<E, R>, ResourceLike>,
  top: CollectionTop,
): Effect.Effect<AssembledDocument, IncludeError | E, R> {
  const wired = resources.map(stringifyLinks);
  return walk(wired, options).pipe(
    Effect.map((resolved) => {
      // `resolved` is `Some` exactly when the request carried `include`.
      const requested = Option.isSome(resolved);
      const built = Handlers.collection(wired.map(asValue), {
        ...top,
        included: includedMembers(options, resolved),
        onResource: onResourceFor(options, wired),
      });
      // The value is the caller's `D` by construction: the wired, stamped
      // resources, `included` when the request carried `include` (empty if
      // nothing remains) or when members survive the dedupe against the
      // primary data, exactly the `top` members `D` declares, and the
      // `jsonapi` member.
      return {
        ...(requested ? built : withoutEmptyIncluded(built)),
        jsonapi: JSONAPI_MEMBER,
      };
    }),
  );
}

// The pagination links of a `Pagination`: computed from `linkTotal` (default
// `totalCount`), and without a `last` key when it is unknown.
const paginationLinks = (pagination: Pagination<string>): Handlers.LinksValue => {
  const links = Handlers.offsetPaginationLinks(
    pagination.baseUrl,
    { offset: pagination.offset, limit: pagination.limit },
    pagination.linkTotal ?? pagination.totalCount,
    pagination.query === undefined ? undefined : { query: pagination.query },
  );
  if (pagination.lastUnknown !== true) return links;
  const { last: _last, ...withoutLast } = links;
  return withoutLast;
};

/**
 * Assembles a JSON:API document around a collection page: every resource
 * stamped and projected as {@link resource} does, `meta.totalCount` and the
 * five pagination links (`Handlers.offsetPaginationLinks`, carrying the
 * request's other query pairs) surfacing the page math, and the page's
 * `include` walk resolved **batched** — one loader call per distinct target
 * type per level across the whole page — into `included`. Members the caller
 * resolved itself (`included`) are emitted alongside. A collection served
 * whole, with no page math, goes through {@link unpaginatedCollection}.
 *
 * `Pagination.linkTotal` decouples the links from `meta.totalCount`, and
 * `Pagination.lastUnknown` omits `links.last`: a search with no corpus count
 * passes `linkTotal = offset + page.length + (hasMore ? 1 : 0)` so `next`
 * exists exactly when there is more (the second example).
 *
 * The page math is offset pagination's. For another style, such as a
 * `Pagination.cursor` endpoint, assemble the page with
 * {@link unpaginatedCollection}, passing the strategy's `meta(page, served)`
 * as `meta`, and set the document's `links` to the strategy's
 * `links(path, page, served)`.
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { Assemble } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * const people = [1, 2, 3].map((n) => ({ type: "people", id: `${n}`, attributes: { name: `P${n}` } }))
 * const document = Effect.runSync(Assemble.collection(people, {
 *   totalCount: 42, offset: 10, limit: 3,
 *   baseUrl: "https://example.test/people",
 *   query: [["filter[q]", "ada"]]
 * }))
 * console.log(document.meta.totalCount, document.links.next)
 * // → 42 https://example.test/people?filter[q]=ada&page[offset]=13&page[limit]=3
 * ```
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { Assemble } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * // A search with no corpus count: `next` exists exactly when there is more,
 * // and the last page is unknown.
 * const offset = 0
 * const hasMore = true
 * const hits = [1, 2, 3].map((n) => ({ type: "people", id: `${n}`, attributes: { name: `P${n}` } }))
 * const document = Effect.runSync(Assemble.collection(hits, {
 *   totalCount: hits.length, offset, limit: 3,
 *   baseUrl: "https://example.test/search",
 *   linkTotal: offset + hits.length + (hasMore ? 1 : 0),
 *   lastUnknown: true
 * }))
 * console.log(document.links.next, "last" in document.links)
 * // → https://example.test/search?page[offset]=3&page[limit]=3 false
 * ```
 *
 * @since 0.16.0 (`linkTotal` and `lastUnknown` since 0.22.0)
 * @category constructors
 */
export const collection = <
  Res extends ResourceLike,
  V = undefined,
  Targets extends Handlers.IncludeTargets = never,
  X extends ResourceLike = never,
  Total extends string = "totalCount",
>(
  resources: ReadonlyArray<Res>,
  pagination: Pagination<Total>,
  options: CollectionOptions<V, Targets, X> = {},
): Effect.Effect<
  CollectionDocument<Res, TargetsIncluded<Targets> | X, Total>,
  IncludeError | Handlers.IncludeTargetError<Targets>,
  Handlers.IncludeTargetServices<Targets>
> =>
  assembleCollection<CollectionDocument<Res, TargetsIncluded<Targets> | X, Total>, V, Targets, X>(
    resources,
    options,
    {
      meta: { [pagination.totalCountName ?? "totalCount"]: pagination.totalCount },
      links: paginationLinks(pagination),
    },
  );

/**
 * Assembles a JSON:API document around a whole, **unpaginated** collection —
 * a small fixed list, or a to-many related collection served in one piece.
 * Everything {@link collection} does except the page math: every resource
 * stamped and projected, the `include` walk validated and resolved batched
 * into `included` alongside any members the caller resolved itself, the
 * `jsonapi` member set — but no `meta.totalCount` and no pagination links,
 * so the document doesn't advertise `next` / `last` cursors the endpoint
 * doesn't honour.
 *
 * Pass `self` — the collection's absolute URL — and the document carries it
 * as `links.self`, with `query` (the request's canonical pairs) appended
 * and serialised as {@link collection}'s pagination links are, so the link
 * names the request the document answers. Without `self` the document has
 * no `links` member at all.
 *
 * Pass `meta` — document-level metadata that isn't page math, such as a
 * generation timestamp or a cache hint — and the document carries it as the
 * top-level `meta`, as given, typed as passed (an object literal keeps its
 * literal type). Without it the document has no `meta` member.
 * `meta.totalCount` is not special-cased: it is emitted verbatim, and with a
 * `self` the document is then structurally a {@link CollectionDocument}; a
 * collection whose total matters is a page of something, and goes through
 * {@link collection}.
 *
 * The return type ({@link UnpaginatedCollectionDocument}) follows the
 * `self` and `meta` passed: no `links` / `meta` member without one, the
 * member required when the option's type excludes `undefined`, and optional
 * when it admits it (a caller forwarding its own optional).
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { Handlers } from "@thomasfosterau/effect-jsonapi"
 * import { Assemble } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * const colours = ["red", "green"].map((id) => ({
 *   type: "colours", id, attributes: { name: id },
 *   relationships: { family: { data: { type: "families", id: "primary" } } }
 * }))
 * const families: Handlers.IncludeTarget = (ids) =>
 *   Effect.succeed(ids.map((id) => ({ type: "families", id, attributes: { name: "Primary" } })))
 * const document = Effect.runSync(Assemble.unpaginatedCollection(colours, {
 *   include: ["family"],
 *   includable: ["family"],
 *   targets: { families }
 * }))
 * console.log(document.data.length, document.included?.length, "links" in document, "meta" in document)
 * // → 2 1 false false
 *
 * // …with the collection's own `self` link, carrying the request's query
 * const linked = Effect.runSync(Assemble.unpaginatedCollection(colours, {
 *   self: "https://example.test/colours",
 *   query: [["include", "family"]],
 *   include: ["family"],
 *   includable: ["family"],
 *   targets: { families }
 * }))
 * console.log(linked.links.self)
 * // → https://example.test/colours?include=family
 *
 * // …with document-level `meta`, typed as passed
 * const stamped = Effect.runSync(Assemble.unpaginatedCollection(colours, {
 *   self: "https://example.test/colours",
 *   meta: { generatedAt: "2026-10-08T00:00:00Z" }
 * }))
 * console.log(stamped.meta.generatedAt, stamped.links.self)
 * // → 2026-10-08T00:00:00Z https://example.test/colours
 * ```
 *
 * @since 0.17.0
 * @category constructors
 */
export const unpaginatedCollection = <
  Res extends ResourceLike,
  V = undefined,
  Targets extends Handlers.IncludeTargets = never,
  Self extends string = never,
  const M extends Handlers.MetaValue = never,
  X extends ResourceLike = never,
>(
  resources: ReadonlyArray<Res>,
  options: UnpaginatedCollectionOptions<V, Targets, Self, M, X> = {},
): Effect.Effect<
  // `Self` is widened to `string`, so a literal `self` doesn't leak into the
  // type; `M` is not, since the document emits that very value.
  UnpaginatedCollectionDocument<
    Res,
    [Self] extends [never] ? never : string,
    M,
    TargetsIncluded<Targets> | X
  >,
  IncludeError | Handlers.IncludeTargetError<Targets>,
  Handlers.IncludeTargetServices<Targets>
> => {
  const links =
    options.self === undefined
      ? {}
      : options.query === undefined
        ? { self: options.self }
        : { self: options.self, query: options.query };
  return assembleCollection<
    UnpaginatedCollectionDocument<
      Res,
      [Self] extends [never] ? never : string,
      M,
      TargetsIncluded<Targets> | X
    >,
    V,
    Targets,
    X
  >(resources, options, options.meta === undefined ? links : { ...links, meta: options.meta });
};

/**
 * Input of {@link relationship}.
 *
 * @since 0.16.0
 * @category models
 */
export interface RelationshipInput<Res extends ResourceLike, I extends ResourceLike, V> {
  /** The (post-mutation) parent resource, whose linkage is the document's `data`. */
  readonly parent: Res;
  /** The relationship key under `parent.relationships`. */
  readonly key: string;
  readonly viewer?: V;
  readonly capabilities?: CapabilitiesHook<NoInfer<V>>;
  /** As {@link Options.capabilitiesOnIncluded}: `false` leaves `included` unstamped. */
  readonly capabilitiesOnIncluded?: boolean;
  /**
   * Resources to carry in `included`, typically the related resources the
   * linkage names. Full linkage applies, and is checked: each must be
   * reachable from the primary identifiers, or {@link relationship} throws.
   */
  readonly included?: ReadonlyArray<I>;
  /**
   * Sparse fieldsets keyed by resource `type` to the field names —
   * attributes and relationships — the caller wants: the
   * `query.fields` of an `Endpoint.getRelationship` declaring `fields`.
   * Applied to the `included` members only: the primary data is resource
   * identifiers, which have no fields to project. Empty / missing
   * means the full resources.
   *
   * @since 0.18.0
   */
  readonly fields?: Handlers.Fields;
}

/**
 * Assembles a §8.4 relationship document: primary `data` is the parent's
 * linkage for `key`, `included` is the extras passed as `included`,
 * deduplicated (empty when none are); `links.related` is the relationship's
 * related link when the parent carries one.
 *
 * Full linkage is checked from the identifiers, as `Handlers.linkage` checks
 * it (`Handlers.buildIncluded`): every `included` member must be
 * reachable from them, directly or through other members' relationships, or
 * the call throws — a programming error in the handler, which surfaces as a
 * defect. The one exemption is the spec's: a relationship `fields` excludes
 * still counts as the linkage it would otherwise carry (§Compound Documents),
 * so `?include=comments.author&fields[comments]=body` passes.
 *
 * The parent itself is never in `included`: the primary data names the
 * related resources, not the parent, so it would be reachable only through a
 * child linking back to it and the document would fail full linkage.
 * A client that needs the post-mutation parent fetches it.
 *
 * Pass `fields` to apply a request's sparse fieldsets to the `included`
 * members, as {@link resource} applies them to every resource it emits; the
 * identifiers in `data` are left as they are.
 *
 * A `paginated` relationship's object carries no `data`, so for one hand it
 * a parent whose `relationships[key]` carries the page being answered
 * (`{ data: pageIds }`): the identifiers are that page, and the `included`
 * members — `?include=comments` on a paginated `comments` — must be the
 * resources on it (and those reached from them), not the whole relationship.
 *
 * @example
 * ```ts
 * import { Assemble } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * const list = {
 *   type: "lists", id: "1", attributes: {},
 *   relationships: { items: { data: [{ type: "books", id: "b1" }], links: { related: "https://example.test/lists/1/items" } } }
 * }
 * const document = Assemble.relationship({ parent: list, key: "items" })
 * console.log(document.data, document.included.length, document.links?.related)
 * // → [ { type: "books", id: "b1" } ] 0 https://example.test/lists/1/items
 *
 * // `?include=items&fields[books]=title`: the identifiers as they are, the
 * // included book narrowed to its title
 * const book = { type: "books", id: "b1", attributes: { title: "Dune", pages: 412 } }
 * const sparse = Assemble.relationship({
 *   parent: list,
 *   key: "items",
 *   included: [book],
 *   fields: { books: ["title"] }
 * })
 * console.log(sparse.data, sparse.included[0]?.attributes)
 * // → [ { type: "books", id: "b1" } ] { title: "Dune" }
 * ```
 *
 * @since 0.16.0 (`fields` since 0.18.0)
 * @category constructors
 */
export function relationship<Res extends ResourceLike, I extends ResourceLike = Res, V = undefined>(
  input: RelationshipInput<Res, I, V>,
): RelationshipDocument<Res, I>;
// The implementation is typed over the erased resources: `included` holds the
// caller's `I` resources, wired, stamped and projected.
export function relationship(
  input: RelationshipInput<ResourceLike, ResourceLike, unknown>,
): AssembledRelationshipDocument {
  // Deduplicated, stamped and projected, and checked for full linkage from
  // the identifiers, as `Handlers.linkage` checks it — with the
  // sparse-fieldset exemption the projection carries.
  const included = Handlers.buildIncluded(
    relationshipRefs(input.parent, input.key),
    (input.included ?? []).map((result) => asValue(stringifyLinks(result))),
    { onResource: onResourceFor(input, []) },
  );
  const rel = readRelationship(input.parent, input.key);
  const related = Option.filter(
    Option.map(
      Option.flatMapNullishOr(rel, ({ links }) => links?.related),
      toLinkString,
    ),
    (related) => related !== "",
  );
  return {
    data: Option.match(rel, { onNone: () => null, onSome: ({ data }) => data ?? null }),
    included,
    ...someMember(
      "links",
      Option.map(related, (related) => ({ related })),
    ),
    jsonapi: JSONAPI_MEMBER,
  };
}

/**
 * A page of an **edge** family — a to-many relationship's own rows, served
 * as a collection under `<base>/<segment>` with no capabilities (an edge has
 * no write surface of its own) and no walk. The one shape every edge family
 * shares, stated once.
 *
 * `input.query` is the rest of the request's query as canonical wire pairs
 * (`Query.canonicalPairs(listQuery)(query)`), exactly as {@link Pagination}'s
 * `query`: every pagination link carries it, so a filtered or sorted edge
 * page's `next` keeps its `filter[…]` and `sort`.
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { Assemble } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * const page = Effect.runSync(
 *   Assemble.edgePage(
 *     "contributions",
 *     { items: [{ type: "contributions", id: "c1", attributes: {} }], totalCount: 3 },
 *     { limit: 1, offset: 0, query: [["filter[role]", "author"]] },
 *     "https://example.test"
 *   )
 * )
 * console.log(page.links.next)
 * // → https://example.test/contributions?filter[role]=author&page[offset]=1&page[limit]=1
 * ```
 *
 * `input.linkTotal`, `input.lastUnknown` and `input.totalCountName` are
 * {@link Pagination}'s, forwarded as given.
 *
 * @since 0.16.0 (`input.query` since 0.21.0, `input.linkTotal` and `input.lastUnknown` since 0.22.0)
 * @category constructors
 */
export const edgePage = <Res extends ResourceLike, Total extends string = "totalCount">(
  segment: string,
  page: { readonly items: ReadonlyArray<Res>; readonly totalCount: number },
  input: {
    readonly limit: number;
    readonly offset: number;
    readonly query?: ReadonlyArray<Query.Pair>;
    readonly linkTotal?: number;
    readonly lastUnknown?: boolean;
    readonly totalCountName?: Total;
  },
  base: string,
  viewer?: Options<unknown, Handlers.IncludeTargets>["viewer"],
): Effect.Effect<CollectionDocument<Res, ResourceLike, Total>> =>
  // No `include` is passed, so the walk's validation can't fail: the error
  // channel really is empty.
  Effect.orDie(
    collection(
      page.items,
      {
        totalCount: page.totalCount,
        offset: input.offset,
        limit: input.limit,
        baseUrl: `${base}/${segment}`,
        ...definedMember("query", input.query),
        ...definedMember("linkTotal", input.linkTotal),
        ...definedMember("lastUnknown", input.lastUnknown),
        ...definedMember("totalCountName", input.totalCountName),
      },
      { viewer, capabilities: noCapabilities },
    ),
  );
