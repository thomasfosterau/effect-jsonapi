/**
 * Server-side document builders.
 *
 * Handlers return values matching their endpoint's document schema. These
 * helpers assemble those values while enforcing the spec's compound-document
 * rules at runtime:
 *
 *   - `included` resources are deduplicated by `(type, id)`, against each
 *     other and against the primary data — a compound document carries one
 *     resource object per `(type, id)` pair
 *   - full linkage: every included resource must be reachable from the
 *     primary data by following resource linkage — the primary data's
 *     relationships, then other included resources' relationships — except
 *     through a relationship a sparse fieldset excludes, which the spec
 *     exempts (`project`)
 *
 * `included` keeps the request's shape: an array — even one that is empty, or
 * that dedup against the primary data empties — emits the member, because a
 * response to a request carrying `include` MUST be a compound document with
 * an `included` key, "even if that `included` key holds an empty array"
 * (JSON:API 1.1 §Fetching Includes). Pass `undefined` when the request carried
 * no `include`, and the member is omitted.
 *
 * They also take an `onResource` hook — a per-resource transform run **once
 * per resource, in every slot**: the primary `data`, every deduplicated
 * `included` member, and the identifiers of a linkage document. That is what
 * makes sparse fieldsets (`project`) and computed per-viewer `meta`
 * (`withMeta`) uniform: a document cannot come out describing one resource
 * type two different ways depending on where it landed.
 *
 * ```ts skip-type-checking
 * handlers.handle("fetch", ({ params, query }) =>
 *   loadArticle(params.id).pipe(Effect.map((article) =>
 *     data(article, {
 *       // `undefined` without `?include=`; `[]` when it names nothing to load
 *       included: query.include === undefined ? undefined : query.include.includes("author") ? [author] : [],
 *       self: `/articles/${article.id}`
 *     })
 *   ))
 * )
 * ```
 *
 * {@link resolveIncluded} is the other half — the walk that *produces*
 * `included` from the paths the client requested, one batched level at a time,
 * so a compound document costs one query per resource type per hop rather than
 * one per reference.
 *
 * @since 0.1.0
 */
import * as MutableHashSet from "effect/MutableHashSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Duration from "effect/Duration";
import { HttpApiSchema } from "effect/http-api";
import type { HttpApi, HttpApiGroup } from "effect/http-api";
import type { JsonApiObject, NoMembers } from "./Document.js";
import {
  LinkRoutes,
  relationshipRelated,
  relationshipSelf,
  resourceSelf,
} from "./internal/linkRoutes.js";
import { serialise, withPagePairs } from "./internal/canonical.js";
import { assign } from "./internal/define.js";
import { isLinkageData, reachable, seeds } from "./internal/linkage.js";
import type { Pair } from "./Query.js";
import { definedMember, someMember, stampMeta } from "./internal/members.js";
import { declarationError } from "./internal/errors.js";

/**
 * The top-level `jsonapi` object *value* (`{ version?, ext?, profile?, meta? }`).
 *
 * @since 0.3.0
 * @category models
 */
export type JsonApiObjectValue = JsonApiObject;

// ---------------------------------------------------------------------------
// Identifiable resources (the runtime shape builders work with)
// ---------------------------------------------------------------------------

/**
 * The minimal runtime shape of a resource object value.
 *
 * Relationship objects either carry inline linkage (`data`) or — for
 * paginated relationships — only `links` / `meta`.
 *
 * @since 0.1.0
 * @category models
 */
export interface ResourceValue {
  readonly type: string;
  readonly id: string;
  readonly relationships?: {
    readonly [key: string]: {
      readonly data?: LinkageValue;
      readonly links?: unknown;
      readonly meta?: unknown;
    };
  };
}

/**
 * The minimal runtime shape of a resource identifier value.
 *
 * @since 0.1.0
 * @category models
 */
export interface ResourceIdentifierValue {
  readonly type: string;
  readonly id: string;
}

/**
 * A link value: either a URL string or a link object.
 *
 * @since 0.1.0
 * @category models
 */
export type LinkValue = string | { readonly href: string };

/**
 * Top-level links accepted by the document builders.
 *
 * @since 0.1.0
 * @category models
 */
export interface LinksValue {
  readonly self?: LinkValue;
  readonly related?: LinkValue;
  readonly describedby?: LinkValue;
  readonly first?: Schema.NullOr<Schema.Schema<LinkValue>>["Type"];
  readonly last?: Schema.NullOr<Schema.Schema<LinkValue>>["Type"];
  readonly prev?: Schema.NullOr<Schema.Schema<LinkValue>>["Type"];
  readonly next?: Schema.NullOr<Schema.Schema<LinkValue>>["Type"];
}

/**
 * Free-form meta values accepted by the document builders.
 *
 * @since 0.1.0
 * @category models
 */
export type MetaValue = Record.ReadonlyRecord<string, unknown>;

// Simplifies intersections for readable hover types.
type Simplify<T> = { readonly [K in keyof T]: T[K] } extends infer S ? S : never;

// ---------------------------------------------------------------------------
// Per-resource transforms
// ---------------------------------------------------------------------------

/**
 * The widest resource-object shape a transform sees: {@link ResourceValue}
 * plus the optional members transforms read and write.
 *
 * A transform is handed every resource the document carries, whatever its
 * type, so this is deliberately the *union* of what a resource object may
 * hold rather than any one resource's shape. Switch on `type` to narrow.
 *
 * @since 0.15.0
 * @category models
 */
export interface AnyResourceValue extends ResourceValue {
  readonly attributes?: Record.ReadonlyRecord<string, unknown>;
  readonly meta?: MetaValue;
  readonly links?: unknown;
}

/**
 * The type-level half of a {@link ResourceTransform}: what the transform does
 * to the type of any resource it is applied to.
 *
 * A transform is applied at more than one type in a single document — the
 * primary resource, each `included` member, each identifier of a linkage
 * document — so its effect on the output type cannot be a single inferred
 * return type. It is written instead as a *type-level function*: an interface
 * whose `Out` member is computed from `this["In"]`, the resource the transform
 * is being applied to, and applied with {@link Transformed}.
 *
 * @since 0.15.0
 * @category type-level
 */
export interface TransformLambda {
  readonly In: unknown;
  readonly Out: unknown;
}

/**
 * Applies a {@link TransformLambda} to one resource type — the type-level
 * counterpart of calling the transform.
 *
 * @since 0.15.0
 * @category type-level
 */
export type Transformed<F extends TransformLambda, Res> = (F & { readonly In: Res })["Out"];

/**
 * The {@link TransformLambda} of a transform that leaves the type alone —
 * what a hand-written `(resource) => resource` function is, and the default
 * when no `onResource` is given.
 *
 * @since 0.15.0
 * @category type-level
 */
export interface IdentityLambda extends TransformLambda {
  readonly Out: this["In"];
}

/**
 * A per-resource transform: the `onResource` hook the document builders apply,
 * once, to every resource object the document carries.
 *
 * It is a *polymorphic* function — one transform, applied at every type in the
 * document — whose effect on each output type is computed by its
 * {@link TransformLambda}. That is what keeps the builders' return type
 * precise: `Handlers.data(article, { onResource: Handlers.project({ articles: ["title"] }) })`
 * has a `data.attributes` of `{ title: string }`, and an `included` of
 * articles projected the same way, rather than a widened `ResourceValue`.
 *
 * Build one with {@link project}, {@link withMeta}, {@link compose} or
 * {@link transform}. A plain function is accepted too, and is checked against
 * the default {@link IdentityLambda}: it must return the resource's own type,
 * which is exactly the guarantee a shape-preserving transform makes.
 *
 * Transforms must be pure functions of the resource they are given: the
 * builders run one at most once per `(type, id)` per document, and reuse that
 * result wherever else the resource appears.
 *
 * @since 0.15.0
 * @category models
 */
export interface ResourceTransform<F extends TransformLambda = IdentityLambda> {
  <Res extends ResourceValue>(resource: Res): Transformed<F, Res>;
}

/**
 * Builds a {@link ResourceTransform} from a runtime function and an explicit
 * {@link TransformLambda} — the escape hatch for per-resource processing the
 * package's own transforms don't cover.
 *
 * The lambda is the promise the function must keep; it is not checked against
 * the implementation, so declare the one the function actually delivers.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Handlers, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.NonEmptyString } })
 * const article = Article.make({ id: Article.Id.make("1"), attributes: { title: "Hi" } })
 *
 * // the type-level half: what this transform does to every resource it sees
 * interface SelfLinkLambda extends Handlers.TransformLambda {
 *   readonly Out: this["In"] & { readonly links: { readonly self: string } }
 * }
 *
 * const withSelfLink = Handlers.transform<SelfLinkLambda>((resource) => ({
 *   ...resource,
 *   links: { self: `/${resource.type}/${resource.id}` }
 * }))
 *
 * const document = Handlers.data(article, { onResource: withSelfLink })
 * // → { data: { type: "articles", id: "1", attributes: { title: "Hi" },
 * //             links: { self: "/articles/1" } } }
 * console.log(document.data.links.self)
 * ```
 *
 * @since 0.15.0
 * @category constructors
 */
export const transform = <F extends TransformLambda>(
  callback: (resource: AnyResourceValue) => AnyResourceValue,
): ResourceTransform<F> => callback;

// ---------------------------------------------------------------------------
// project — sparse fieldsets
// ---------------------------------------------------------------------------

/**
 * A sparse-fieldset selection: the field names — attributes and relationships
 * — requested per resource type. This is the decoded `fields` member
 * of a query schema
 * (`Query.schema(Article, { fields: true })`), so a handler passes
 * `query.fields` straight through.
 *
 * @since 0.15.0
 * @category models
 */
export interface Fields {
  readonly [type: string]: ReadonlyArray<string>;
}

// The attributes a fieldset selects. A selection known only as an *array* of
// names (a `query.fields` value, whose contents are a runtime fact) can be any
// subset of them, so every selected attribute becomes optional; a literal
// tuple is exact, and the empty tuple (`?fields[TYPE]=`) selects none.
// No set at all (`undefined` alone) selects every attribute, as at runtime.
type SelectedAttributes<A, Keys> = [Keys] extends [never]
  ? A
  : [Keys] extends [ReadonlyArray<string>]
    ? [Keys[number]] extends [never]
      ? NoMembers
      : number extends Keys["length"]
        ? Simplify<Partial<Pick<A, Extract<keyof A, Keys[number]>>>>
        : Simplify<Pick<A, Extract<keyof A, Keys[number]>>>
    : A;

// The `relationships` a fieldset keeps: the member as narrowed by
// `SelectedAttributes`, optional because the projection omits it when nothing
// is left in it, and absent when a literal set keeps none of it.
type SelectedRelationships<Res, Keys> = {
  readonly [
    K in keyof Res as K extends "relationships"
      ? [keyof SelectedAttributes<Exclude<Res[K], undefined>, Keys>] extends [never]
        ? never
        : K
      : never
  ]+?: SelectedAttributes<Exclude<Res[K], undefined>, Keys>;
};

/**
 * The type of a resource with a sparse fieldset applied: `attributes` and
 * `relationships` narrowed to the names requested for its type, everything
 * else untouched. A type with no requested set is left exactly as it is; an
 * empty requested set (`[]`) leaves `attributes` empty and `relationships`
 * absent.
 *
 * @since 0.15.0 (`relationships` since 0.18.0)
 * @category type-level
 */
export type Projected<Res, F> = Res extends { readonly type: infer T; readonly attributes: infer A }
  ? T extends keyof F
    ? [Exclude<F[T], undefined>] extends [never]
      ? Res
      : Simplify<
          Omit<Res, "attributes" | "relationships"> & {
            readonly attributes: SelectedAttributes<A, Exclude<F[T], undefined>>;
          } & SelectedRelationships<Res, Exclude<F[T], undefined>>
        >
    : Res
  : Res;

/**
 * The {@link TransformLambda} of {@link project}.
 *
 * @since 0.15.0
 * @category type-level
 */
export interface ProjectLambda<F> extends TransformLambda {
  readonly Out: Projected<this["In"], F>;
}

const selectMembers = <V>(
  members: { readonly [key: string]: V },
  requested: MutableHashSet.MutableHashSet<string>,
) => {
  const projected: Record<string, V> = {};
  Array.forEach(Record.keys(members), (name) => {
    // An own `__proto__` member (as `JSON.parse` gives) stays a member.
    if (MutableHashSet.has(requested, name)) assign(projected, name, members[name]);
  });
  return projected;
};

// The set of field names `fields` requests for `type`, or `None` when it
// requests none (the type's fields are the server's to choose). Called per
// resource: `None` is a shared value, so a type with no set allocates nothing.
const requestedFor = (
  fields: Option.Option<Fields>,
  type: string,
): Option.Option<MutableHashSet.MutableHashSet<string>> => {
  if (Option.isNone(fields) || !Object.hasOwn(fields.value, type)) return Option.none();
  const requested = fields.value[type];
  return requested === undefined
    ? Option.none()
    : Option.some(MutableHashSet.fromIterable(requested));
};

const projectResource = (
  resource: AnyResourceValue,
  fields: Option.Option<Fields>,
): AnyResourceValue => {
  // No requested set for this type leaves every field. A *present* empty set
  // (`?fields[TYPE]=`) is the spec's "no fields" (§Sparse Fieldsets: "An empty
  // value indicates that no fields should be returned") and projects
  // `attributes` to `{}` like any other set.
  const found = requestedFor(fields, resource.type);
  if (Option.isNone(found)) return resource;
  const requested = found.value;
  const { attributes, relationships } = resource;
  // Resource identifiers (and any resource with neither member) have nothing
  // to project.
  if (attributes === undefined && relationships === undefined) return resource;
  const { relationships: _relationships, ...rest } = resource;
  // A relationship is a field (§Resource Object Fields), dropped whole —
  // `data`, `links` and `meta` alike — when the set does not name it.
  // A `relationships` member left with nothing in it is omitted.
  const kept = relationships === undefined ? {} : selectMembers(relationships, requested);
  return {
    ...rest,
    ...definedMember(
      "attributes",
      attributes === undefined ? undefined : selectMembers(attributes, requested),
    ),
    ...definedMember(
      "relationships",
      Array.isReadonlyArrayNonEmpty(Record.keys(kept)) ? kept : undefined,
    ),
  };
};

// The fieldset a transform built by `project` applies, and so excludes the
// relationships of — what the builders' full-linkage check exempts.
// `compose` and the builders' memoisation carry it to the transform they
// build.
const projections = new WeakMap<ResourceTransform<TransformLambda>, Fields>();

// The fieldset `transform` applies, when `project` (or a composition of it)
// built it.
const projectionOf = (transform?: ResourceTransform<TransformLambda>): Option.Option<Fields> =>
  transform === undefined ? Option.none() : Option.fromUndefinedOr(projections.get(transform));

// Registers `transform` as applying `fields`, and hands it back.
const projecting = <T extends ResourceTransform<TransformLambda>>(
  transform: T,
  fields: Option.Option<Fields>,
): T => {
  if (Option.isSome(fields)) projections.set(transform, fields.value);
  return transform;
};

// The fieldset two projections in turn apply: a field survives both only when
// each set that names its type requests it.
const bothProjections = (
  first: Option.Option<Fields>,
  second: Option.Option<Fields>,
): Option.Option<Fields> => {
  if (Option.isNone(first)) return second;
  if (Option.isNone(second)) return first;
  const types = Array.dedupe([
    ...Record.keys<string, Fields[string]>(first.value),
    ...Record.keys<string, Fields[string]>(second.value),
  ]);
  return Option.some(
    Record.fromEntries(
      types.flatMap((type) =>
        Option.match(requestedFor(first, type), {
          onNone: () =>
            Array.map(
              Array.fromOption(requestedFor(second, type)),
              (mutableHashSet) => [type, [...mutableHashSet]] as const,
            ),
          onSome: (mutableHashSet) => [
            [
              type,
              Option.match(requestedFor(second, type), {
                onNone: () => [...mutableHashSet],
                onSome: (other) =>
                  [...mutableHashSet].filter((name) => MutableHashSet.has(other, name)),
              }),
            ] as const,
          ],
        }),
      ),
    ),
  );
};

/**
 * Applies a sparse fieldset (§Sparse Fieldsets) to a resource: `attributes` is
 * narrowed to the names requested for the resource's type.
 *
 * Two behaviours make it safe to apply to every resource in a document:
 *
 *   - a type with **no requested set** (`fields[TYPE]` absent) is returned
 *     unchanged: the spec leaves that type's fields to the server, and every
 *     field is what it already carries. A requested **empty** set
 *     (`?fields[TYPE]=`, decoded as `[]`) is the spec's "no fields", not
 *     "every field", and projects `attributes` to `{}`;
 *   - only fields are projected — `attributes` and `relationships`, which
 *     JSON:API 1.1 counts as fields together (§Resource Object Fields).
 *     A relationship the set does not name is dropped whole, its `links` and
 *     `meta` with its `data`, and a `relationships` member left empty is
 *     omitted, so an empty set drops every relationship. The resource's own
 *     `links` and `meta` are left alone, and a resource identifier (neither
 *     member) is returned as is.
 *
 * Dropping a relationship can unlink the `included` members only it reached
 * (`?include=author&fields[articles]=title`). The spec exempts exactly that
 * case from full linkage (§Compound Documents: "when relationship fields that
 * would otherwise contain linkage data are excluded due to sparse
 * fieldsets"), so the transform `project(fields)` builds carries its
 * fieldset, through {@link compose} too, and the document builders'
 * full-linkage check follows the linkage of the relationships it excluded as
 * if it were still there ({@link buildIncluded}).
 *
 * Dual API: `project(fields)` builds the {@link ResourceTransform} the
 * document builders take as `onResource`, which is what applies the fieldset
 * **uniformly** to the primary data and every `included` member;
 * `project(resource, fields)` projects one resource directly.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Handlers, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * const article = Article.make({
 *   id: Article.Id.make("1"),
 *   attributes: { title: "Hi", body: "…" },
 *   relationships: { author: { data: { type: "people", id: Person.Id.make("9") } } }
 * })
 *
 * // data-first: one resource; a relationship is a field too
 * const projected = Handlers.project(article, { articles: ["title"] })
 * console.log(projected.attributes)      // → { title: "Hi" }
 * console.log("relationships" in projected)   // → false — `author` was not requested
 *
 * const withAuthor = Handlers.project(article, { articles: ["title", "author"] })
 * console.log(withAuthor.relationships)  // → { author: { data: { type: "people", id: "9" } } }
 *
 * // no requested set for this type → unchanged
 * console.log(Handlers.project(article, { people: ["firstName"] }).attributes)
 * // → { title: "Hi", body: "…" }
 *
 * // an empty set (`?fields[articles]=`) → no attributes, no relationships
 * console.log(Handlers.project(article, { articles: [] }).attributes)
 * // → {}
 *
 * // data-last: the hook the builders apply to every resource in the document.
 * // `?include=author&fields[articles]=title`: `author` is excluded, so the
 * // included person is exempt from full linkage (§Compound Documents)
 * const author = Person.make({
 *   id: Person.Id.make("9"),
 *   attributes: { firstName: "Dan", lastName: "Gebhardt" }
 * })
 * const document = Handlers.data(article, {
 *   included: [author],
 *   onResource: Handlers.project({ articles: ["title"] })
 * })
 * console.log(document.data.attributes)  // → { title: "Hi" }
 * console.log(document.included?.length)  // → 1
 * ```
 *
 * @see {@link https://jsonapi.org/format/1.1/#fetching-sparse-fieldsets}
 * @since 0.15.0
 * @category constructors
 */
export function project<const F extends Fields>(fields?: F): ResourceTransform<ProjectLambda<F>>;
export function project<Res extends ResourceValue, const F extends Fields>(
  resource: Res,
  fields?: F,
): Projected<Res, F>;
export function project(
  ...args: readonly [fields?: Fields] | readonly [resource: AnyResourceValue, fields?: Fields]
) {
  const [first, second] = args;
  if (first !== undefined && isResourceArgument(first))
    return projectResource(first, Option.fromUndefinedOr(second));
  const fields = Option.fromUndefinedOr(first);
  return projecting((resource: AnyResourceValue) => projectResource(resource, fields), fields);
}

// Data-first when a resource leads: its `type` is a string, where a
// fieldset's members (a `type` key included) are arrays.
const isResourceArgument = (value: Fields | AnyResourceValue): value is AnyResourceValue =>
  Predicate.hasProperty(value, "type") && Predicate.isString(value.type);

// ---------------------------------------------------------------------------
// withMeta — computed per-resource meta
// ---------------------------------------------------------------------------

// The `meta` a resource already carries, if any.
type ExistingMeta<Res> = Res extends { readonly meta?: infer E } ? Exclude<E, undefined> : never;

// What `withMeta` leaves under `meta`: the computed members merged over
// whatever the resource already declared.
type MergedMeta<Res, M extends MetaValue> = [ExistingMeta<Res>] extends [never]
  ? M
  : Simplify<ExistingMeta<Res> & M>;

/**
 * The type of a resource with computed `meta` merged in. The member stays
 * optional: a computation that produces nothing leaves the resource without a
 * `meta` member rather than with an empty one.
 *
 * @since 0.15.0
 * @category type-level
 */
export type WithMeta<Res, M extends MetaValue> = Res extends AnyResourceValue
  ? Simplify<Omit<Res, "meta"> & { readonly meta?: MergedMeta<Res, M> }>
  : Res;

/**
 * The {@link TransformLambda} of {@link withMeta}.
 *
 * @since 0.15.0
 * @category type-level
 */
export interface WithMetaLambda<M extends MetaValue> extends TransformLambda {
  readonly Out: WithMeta<this["In"], M>;
}

/**
 * Builds a {@link ResourceTransform} that stamps computed `meta` onto every
 * resource the document carries — the standard home for per-viewer,
 * server-computed facts about a resource (`canEdit`, `canDelete`, …).
 *
 * The computed members are merged **over** whatever `meta` the resource
 * already carries. If the merged result is empty, the resource is emitted with
 * **no** `meta` member: to the spec an empty `meta` object is a present-but-empty
 * meta, which says something different from saying nothing.
 *
 * The computation is handed every resource in the document, of every type, so
 * it receives the widest {@link AnyResourceValue} shape — switch on `type` to
 * narrow, and return `Option.none()` for the resources it has nothing to say
 * about.
 *
 * @example
 * ```ts
 * import { Option, Schema } from "effect"
 * import { Handlers, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.NonEmptyString } })
 * const article = Article.make({ id: Article.Id.make("1"), attributes: { title: "Hi" } })
 *
 * const forViewer = (viewer: { readonly id: string; readonly admin: boolean }) =>
 *   Handlers.withMeta((resource) => Option.some({ canEdit: viewer.admin && resource.type === "articles" }))
 *
 * const document = Handlers.data(article, { onResource: forViewer({ id: "9", admin: true }) })
 * console.log(document.data.meta)   // → { canEdit: true }
 *
 * // nothing computed → no `meta` member, rather than an empty one
 * console.log("meta" in Handlers.data(article, { onResource: Handlers.withMeta(() => Option.none()) }).data)
 * // → false
 * ```
 *
 * @since 0.15.0
 * @category constructors
 */
export function withMeta<const M extends MetaValue>(
  compute: (resource: AnyResourceValue) => Option.Option<M>,
): ResourceTransform<WithMetaLambda<M>>;
// Erased: stamping `meta` is what `WithMetaLambda` types.
export function withMeta(
  compute: (resource: AnyResourceValue) => Option.Option<MetaValue>,
): (resource: AnyResourceValue) => AnyResourceValue {
  return (resource) => stampMeta(resource, Option.getOrUndefined(compute(resource)));
}

// ---------------------------------------------------------------------------
// compose
// ---------------------------------------------------------------------------

/**
 * The {@link TransformLambda} of {@link compose}: `second` applied to the
 * output of `first`.
 *
 * @since 0.15.0
 * @category type-level
 */
export interface ComposeLambda<
  A extends TransformLambda,
  B extends TransformLambda,
> extends TransformLambda {
  readonly Out: Transformed<B, Transformed<A, this["In"]>>;
}

/**
 * Composes two transforms into one: `first`, then `second`. Nest it for more.
 *
 * A document has a single `onResource` hook by design — one pass, applied
 * once per resource — so a handler that both projects a fieldset and stamps
 * computed `meta` composes the two here rather than running two passes.
 *
 * @example
 * ```ts
 * import { Option, Schema } from "effect"
 * import { Handlers, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String }
 * })
 * const article = Article.make({ id: Article.Id.make("1"), attributes: { title: "Hi", body: "…" } })
 *
 * const onResource = Handlers.compose(
 *   Handlers.project({ articles: ["title"] }),
 *   Handlers.withMeta((resource) => Option.some({ href: `/${resource.type}/${resource.id}` }))
 * )
 *
 * const document = Handlers.data(article, { onResource })
 * console.log(document.data.attributes)  // → { title: "Hi" }
 * console.log(document.data.meta)        // → { href: "/articles/1" }
 * ```
 *
 * @since 0.15.0
 * @category combinators
 */
export const compose = <A extends TransformLambda, B extends TransformLambda>(
  first: ResourceTransform<A>,
  second: ResourceTransform<B>,
): ResourceTransform<ComposeLambda<A, B>> =>
  projecting(
    (resource: ResourceValue) => second(transformedResource(first, resource)),
    bothProjections(projectionOf(first), projectionOf(second)),
  );

// ---------------------------------------------------------------------------
// Compound documents
// ---------------------------------------------------------------------------

const key = (identifier: ResourceIdentifierValue): string => `${identifier.type}\0${identifier.id}`;

// The keys of every resource identifier in a resource's inline relationship
// linkage — the edges the full-linkage walk follows out of it.
const linkageKeys = (resource: ResourceValue): Array<string> =>
  Array.flatMap(Record.values(resource.relationships ?? {}), ({ data: linkage }) =>
    linkage === null || linkage === undefined
      ? []
      : Array.map(globalThis.Array.isArray(linkage) ? linkage : [linkage], key),
  );

// The edges the full-linkage walk follows out of a resource as emitted
// (`mapped`), given the resource it was shaped from (`original`) and the
// fieldset the transform applied: the emitted linkage, and the linkage of
// every relationship of the original the fieldset excludes for its type. The
// spec waives full linkage "when relationship fields that would otherwise
// contain linkage data are excluded due to sparse fieldsets" (§Compound
// Documents), so the walk counts them as the linkage they would
// otherwise have carried. A relationship the transform dropped for any
// other reason is not counted.
const walkKeys = (
  mapped: ResourceValue,
  original: ResourceValue,
  fields: Option.Option<Fields>,
): Array<string> => {
  const requested = requestedFor(fields, original.type);
  if (Option.isNone(requested) || original.relationships === undefined) return linkageKeys(mapped);
  const excluded = Record.filter(
    original.relationships,
    (_, name) => !MutableHashSet.has(requested.value, name),
  );
  return [...linkageKeys(mapped), ...linkageKeys({ ...original, relationships: excluded })];
};

// Wraps a transform so it runs at most once per `(type, id)`, handing back
// the same value everywhere that resource appears in the document. A resource
// offered as both primary data and an `included` member is shaped once, for
// the primary slot, and `buildIncluded` then drops it from `included`.
const memoise = <F extends TransformLambda>(
  onResource: ResourceTransform<F>,
): ResourceTransform<F> => {
  const mapped = MutableHashMap.empty<string, unknown>();
  return projecting((resource: ResourceValue) => {
    const keyText = key(resource);
    const memoised = MutableHashMap.get(mapped, keyText);
    if (Option.isSome(memoised)) return memoised.value;
    const transformed = onResource(resource);
    MutableHashMap.set(mapped, keyText, transformed);
    return transformed;
  }, projectionOf(onResource));
};

// A resource through a transform, as the resource object the documents place.
// `TransformLambda` leaves its `Out` open, so a transform that drops `type` or
// `id` is a programming error, reported here rather than as a malformed
// document.
const transformedResource = (
  onResource: ResourceTransform<TransformLambda>,
  resource: ResourceValue,
): ResourceValue => {
  const value = onResource(resource);
  if (isResourceObject(value)) return value;
  throw declarationError(
    "Handlers: an `onResource` transform returned a value without a string `type` and `id`",
  );
};

const isResourceObject = <A>(value: A): value is A & ResourceIdentifierValue =>
  Predicate.hasProperty(value, "type") &&
  Predicate.hasProperty(value, "id") &&
  Predicate.isString(value.type) &&
  Predicate.isString(value.id);

// Applies a transform to every resource of an array, or hands the array back
// when there is none.
const mapResources = <F extends TransformLambda>(
  resources: ReadonlyArray<ResourceValue>,
  onResource?: ResourceTransform<F>,
): ReadonlyArray<ResourceValue> =>
  onResource === undefined
    ? resources
    : resources.map((resource) => transformedResource(onResource, resource));

/**
 * Deduplicates included resources by `(type, id)`, applies the per-resource
 * transform, and verifies the spec's full-linkage rule: every included
 * resource must be reachable from the primary data by following resource
 * linkage.
 *
 * Dedup is document-wide: a resource already present in `primary` is dropped
 * from `included` rather than repeated, since a compound document MUST NOT
 * include more than one resource object for each `(type, id)` pair. That is
 * the case a heterogeneous collection hits whenever an include target is also
 * one of the hits.
 *
 * The three steps run in that order deliberately. Dedup first, so `onResource`
 * runs once per distinct resource rather than once per occurrence; the
 * transform before the check, so the check sees the `included` members the
 * document actually emits — a transform that drops `relationships` can break
 * full linkage, and saying so is the point of the check.
 *
 * `onResource` shapes only `included` here: the check reads `primary` as
 * passed. {@link data} and {@link collection} pass their already-transformed
 * primary data; called directly, pass `primary` as the document will emit it.
 *
 * The check walks reachability from the primary data, the same walk the
 * conformance kit's `spec/document/full-linkage` rule makes: it starts from
 * the identifiers in `primary`'s relationships and follows the relationships
 * of each `included` member it reaches. A member passes only when that walk
 * reaches it. Being referenced is not enough: a cycle of members the primary
 * data no longer reaches, or a member whose only reference is its own, fails.
 *
 * `primary` may instead be a relationship document's resource linkage — every
 * element a bare identifier, with no `attributes`, `relationships` or `links`
 * (`Handlers.linkage`'s `data`, as an array). Then the walk starts from those
 * identifiers themselves (JSON:API 1.1 §Compound Documents), and `included` is
 * not deduplicated against them, since an identifier is not a resource object.
 * {@link data} and {@link collection} always read their primary data
 * as resource objects.
 *
 * Under a sparse fieldset the check has one exemption, the spec's own
 * (§Compound Documents: "when relationship fields that would otherwise
 * contain linkage data are excluded due to sparse fieldsets"). When
 * `onResource` is a {@link project} transform (or a {@link compose} of one),
 * the walk also follows the linkage of every relationship that fieldset
 * excludes, as each `included` member carried it before the transform: a
 * member reached only through `author` under
 * `?include=author&fields[articles]=title` passes. `primary` is read as
 * passed, so pass it with the relationships its fieldset excludes still on it
 * when they are what links `included` — or let {@link data} and
 * {@link collection}, which follow them from the resources they were given,
 * build the document. A relationship a transform drops for any other reason
 * is not exempt.
 *
 * It checks the value it is given, which counts every relationship key a
 * resource carries. Encoding through an endpoint's schema drops a
 * relationship the resource does not declare, so a member linked only through
 * one passes here and is unreachable on the wire; `Middleware.SchemaErrors`
 * re-runs the walk on the encoded document and answers that with a 500.
 * This option's `checkLinkage: false` does not reach that check.
 *
 * The transform is keyed off the resource as given, so it must not change a
 * resource's `type` or `id`.
 *
 * A linkage violation is a programming error in the handler, so it throws
 * (surfacing as a defect) rather than failing the request.
 *
 * @since 0.1.0
 * @category utils
 */
export const buildIncluded = <
  Included extends ResourceValue,
  F extends TransformLambda = IdentityLambda,
>(
  primary: ReadonlyArray<ResourceValue>,
  included: ReadonlyArray<Included>,
  options?: {
    /**
     * `false` skips the full-linkage check, which is on by default. The check
     * walks from `primary` as passed through the `included` members after
     * dedup and `onResource` — so pass `primary` as the document will emit it.
     * `included` from {@link resolveIncluded} is not on its own a reason to
     * skip it: a transform that touches `relationships` can orphan members the
     * resolver linked. Skip it only when you know every emitted `included`
     * member is reachable from the emitted primary data.
     */
    readonly checkLinkage?: boolean;
    /**
     * Applied to every deduplicated included resource, after dedup and before
     * the full-linkage check.
     *
     * @since 0.15.0
     */
    readonly onResource?: ResourceTransform<F>;
  },
): ReadonlyArray<Transformed<F, Included>> =>
  includedFor(primary, isLinkageData(primary), included, options);

// `buildIncluded`, told whether `primary` is resource linkage rather than
// resource objects. `data` and `collection` pass `false`: their primary data
// is resource objects however bare, and a bare one's included copy is a
// duplicate to drop, not a member to link.
// `originals` are the primary resources `primary` was shaped from, in the same
// order — the relationships a fieldset excluded from them are followed from
// there — and `primary` itself when it was not shaped.
const includedFor = <Included extends ResourceValue, F extends TransformLambda>(
  primary: ReadonlyArray<ResourceValue>,
  asLinkage: boolean,
  included: ReadonlyArray<Included>,
  options?: Parameters<typeof buildIncluded<Included, F>>[2],
  originals: ReadonlyArray<ResourceValue> = primary,
): ReadonlyArray<Transformed<F, Included>> => {
  // Dedupe by (type, id), against the primary data as well as within
  // `included`: the one-resource-object-per-pair rule is document-wide.
  // Linkage is no resource object, so there is nothing to dedupe against.
  const seen = MutableHashSet.fromIterable(asLinkage ? [] : primary.map(key));
  const deduped = Array.filter(included, (resource) => {
    const keyText = key(resource);
    if (MutableHashSet.has(seen, keyText)) return false;
    MutableHashSet.add(seen, keyText);
    return true;
  });

  // One transform pass over the survivors.
  const mapped = mapResources(deduped, options?.onResource);

  // Full linkage: every included resource is reachable from the primary data,
  // through its linkage and then through other included members' linkage.
  // Under a `project` transform's fieldset, a relationship it excluded is
  // followed as the resource carried it before the transform.
  if (options?.checkLinkage !== false) {
    const fields = projectionOf(options?.onResource);
    const members = HashMap.fromIterable(
      Array.map(Array.zip(mapped, deduped), ([resource, original]) => [
        key(resource),
        walkKeys(resource, original, fields),
      ]),
    );
    const start = seeds(
      Array.zip(primary, originals),
      asLinkage,
      ([identifier]) => [key(identifier)],
      ([resource, original]) => walkKeys(resource, original, fields),
    );
    const linked = reachable(start, (text) =>
      Option.getOrElse(HashMap.get(members, text), (): ReadonlyArray<string> => []),
    );
    Array.forEach(mapped, (resource) => {
      if (!MutableHashSet.has(linked, key(resource))) {
        throw declarationError(
          `JSON:API full linkage violation: included resource "${resource.type}:${resource.id}" ` +
            `is not reachable from the primary data through resource linkage ` +
            `(https://jsonapi.org/format/1.1/#document-compound-documents)`,
        );
      }
    });
  }

  return mapped;
};

// ---------------------------------------------------------------------------
// Compound-document include resolution
// ---------------------------------------------------------------------------

/**
 * A batch loader for one resource type: given the ids the walk reached at the
 * current level, load those resources.
 *
 * The resolver calls a target **once per level**, with every distinct id that
 * level collected — never once per reference — so a loader should issue one
 * query for the whole array. Ids it cannot resolve (deleted rows, rows this
 * viewer may not see) are simply left out of the result; the resolver drops
 * them from `included` rather than failing. A genuine fault (the database is
 * down) belongs in the error channel, where it fails the document.
 *
 * @since 0.15.0
 * @category models
 */
export type IncludeTarget<A extends ResourceValue = ResourceValue, E = never, Req = never> = (
  ids: ReadonlyArray<string>,
) => Effect.Effect<ReadonlyArray<A>, E, Req>;

/**
 * The registry {@link resolveIncluded} walks: one {@link IncludeTarget} per
 * resource **type**, keyed by the `type` the linkage carries.
 *
 * Keying by type rather than by relationship name is what makes a
 * heterogeneous to-many (`{ data: [{ type: "articles" … }, { type: "comments" … }] }`)
 * cost one query per type, and what lets a type reached by several paths share
 * a single loader. A type with no entry is not loadable, so references to it
 * are dropped — the same outcome as an id the loader didn't return.
 *
 * Declare a registry with `satisfies Handlers.IncludeTargets` rather than
 * annotating it: the loaders' own resource, error and service types are then
 * still visible to {@link resolveIncluded}, which projects them onto the
 * effect it returns ({@link IncludeTargetResource}, {@link IncludeTargetError},
 * {@link IncludeTargetServices}).
 *
 * @since 0.15.0
 * @category models
 */
export interface IncludeTargets<E = unknown, Req = unknown> {
  readonly [type: string]: IncludeTarget<ResourceValue, E, Req>;
}

// The `(resource, error, services)` triple a target's Effect carries.
type IncludeTargetTypes<T> = T extends (
  ids: ReadonlyArray<string>,
) => Effect.Effect<ReadonlyArray<infer A>, infer E, infer Req>
  ? { readonly resource: A; readonly error: E; readonly services: Req }
  : never;

/**
 * The union of resource values a target registry can produce — the
 * `included` element type {@link resolveIncluded} resolves to.
 *
 * @since 0.15.0
 * @category type-level
 */
export type IncludeTargetResource<Targets extends IncludeTargets> = IncludeTargetTypes<
  Targets[keyof Targets]
>["resource"];

/**
 * The union of failures a target registry's loaders can raise.
 *
 * @since 0.15.0
 * @category type-level
 */
export type IncludeTargetError<Targets extends IncludeTargets> = IncludeTargetTypes<
  Targets[keyof Targets]
>["error"];

/**
 * The union of services a target registry's loaders require.
 *
 * @since 0.15.0
 * @category type-level
 */
export type IncludeTargetServices<Targets extends IncludeTargets> = IncludeTargetTypes<
  Targets[keyof Targets]
>["services"];

/**
 * Options of {@link resolveIncluded}.
 *
 * @since 0.15.0
 * @category models
 */
export interface ResolveIncludedOptions {
  /**
   * How many of a level's loader calls may run at once. Defaults to
   * `"unbounded"`, which is a level's distinct target types — a number you
   * control, since it is bounded by the registry, not by the request.
   */
  readonly concurrency?: number | "unbounded";
  /**
   * The maximum number of relationship hops to walk. Defaults to `3`; an
   * `Include.Surface` may legalise paths up to `Include.MAX_DEPTH` hops, so
   * a walk serving one needs a `depth` at least as deep as its deepest path
   * (`ResourceService.layer` sets it from the endpoint's own).
   *
   * §7.1 leaves the bound implementation-defined, and each hop is another
   * round of loader calls, so this is a denial-of-service boundary as much as
   * an ergonomic one: raise it only as far as the paths you actually serve
   * need. Segments beyond the cap are not walked.
   */
  readonly depth?: number;
}

// A node of the trie the requested paths form: `["author", "comments.author"]`
// becomes `{ author: {}, comments: { author: {} } }`. Paths sharing a prefix
// share the node, so the prefix is walked once however many paths spell it.
interface PathNode {
  readonly segment: string;
  readonly children: MutableHashMap.MutableHashMap<string, PathNode>;
}

// The requested paths as a trie. `Map` preserves insertion order, so walking
// it walks the paths in the order the client asked for them.
const pathTrie = (
  paths: ReadonlyArray<string>,
): MutableHashMap.MutableHashMap<string, PathNode> => {
  const root = MutableHashMap.empty<string, PathNode>();
  Array.forEach(paths, (path) => {
    Array.reduce(
      Array.filter(path.split("."), (segment) => segment !== ""),
      root,
      (level, segment) => {
        let node = Option.getOrUndefined(MutableHashMap.get(level, segment));
        if (node === undefined) {
          node = { segment, children: MutableHashMap.empty() };
          MutableHashMap.set(level, segment, node);
        }
        return node.children;
      },
    );
  });
  return root;
};

const isIdentifier = (linkage: LinkageValue): linkage is ResourceIdentifierValue =>
  linkage !== null && !globalThis.Array.isArray(linkage);

// The identifiers one relationship's inline linkage carries. A `paginated`
// relationship has no `data` — its members are reachable only through the
// `related` link — so it contributes nothing to a walk.
const linkageIdentifiers = (
  resource: ResourceValue,
  name: string,
): ReadonlyArray<ResourceIdentifierValue> => {
  const linkage = resource.relationships?.[name]?.data;
  if (linkage === null || linkage === undefined) return [];
  return isIdentifier(linkage) ? [linkage] : linkage;
};

// One level of the walk: the trie nodes still to read, and the resources to
// read them off.
interface Level {
  readonly nodes: MutableHashMap.MutableHashMap<string, PathNode>;
  readonly parents: ReadonlyArray<ResourceValue>;
}

const resolve = <E, Req>(
  primary: ReadonlyArray<ResourceValue>,
  paths: ReadonlyArray<string>,
  targets: IncludeTargets<E, Req>,
  concurrency: number | "unbounded",
  depth: number,
): Effect.Effect<ReadonlyArray<ResourceValue>, E, Req> =>
  Effect.gen(function* () {
    // Every resource the document already holds, keyed `type\0id`. Seeded with
    // the primary data: a resource already in `data` is never loaded again and
    // never emitted into `included` (the spec's one-resource-object-per-`(type,
    // id)` rule spans the whole document), but the walk still steps *through*
    // it, which is what makes a cycle terminate instead of looping.
    const known = MutableHashMap.empty<string, ResourceValue>();
    Array.forEach(primary, (resource) => {
      MutableHashMap.set(known, key(resource), resource);
    });

    // `included`, in walk order.
    const included: Array<ResourceValue> = [];

    let level: ReadonlyArray<Level> = [{ nodes: pathTrie(paths), parents: primary }];
    let hops = depth;

    yield* Effect.whileLoop({
      while: () => Array.isReadonlyArrayNonEmpty(level) && hops > 0,
      body: () =>
        Effect.gen(function* () {
          hops--;
          // Every identifier this level reaches, deduplicated across paths, parents
          // and rows, in walk order — and, per branch that has further segments,
          // the keys it reached, so the next level knows its parents.
          const levelIdentifiers = MutableHashMap.empty<string, ResourceIdentifierValue>();
          const branches: Array<{
            readonly nodes: MutableHashMap.MutableHashMap<string, PathNode>;
            readonly keys: ReadonlyArray<string>;
          }> = [];
          Array.forEach(level, ({ nodes, parents }) => {
            Array.forEach(MutableHashMap.values(nodes), (node) => {
              const keys: Array<string> = [];
              const reached = MutableHashSet.empty<string>();
              Array.forEach(parents, (parent) => {
                Array.forEach(linkageIdentifiers(parent, node.segment), (identifier) => {
                  const keyText = key(identifier);
                  if (MutableHashSet.has(reached, keyText)) return;
                  MutableHashSet.add(reached, keyText);
                  keys.push(keyText);
                  if (!MutableHashMap.has(levelIdentifiers, keyText))
                    MutableHashMap.set(levelIdentifiers, keyText, identifier);
                });
              });
              if (MutableHashMap.size(node.children) > 0)
                branches.push({ nodes: node.children, keys });
            });
          });

          // One batch per distinct type, holding only the ids the document doesn't
          // already have. A type with no target is not loadable: its references are
          // dropped here.
          const batches: Array<{
            readonly load: IncludeTarget<ResourceValue, E, Req>;
            readonly ids: Array<string>;
          }> = [];
          const byType = MutableHashMap.empty<string, Array<string>>();
          Array.forEach(levelIdentifiers, ([text, identifier]) => {
            if (MutableHashMap.has(known, text)) return;
            if (!Object.hasOwn(targets, identifier.type)) return;
            const ids = Option.getOrUndefined(MutableHashMap.get(byType, identifier.type));
            if (ids === undefined) {
              const fresh = [identifier.id];
              MutableHashMap.set(byType, identifier.type, fresh);
              const load = targets[identifier.type];
              if (load !== undefined) batches.push({ load, ids: fresh });
            } else {
              ids.push(identifier.id);
            }
          });

          const rows = yield* Effect.forEach(batches, ({ ids, load }) => load(ids), {
            concurrency,
          });

          // Index what came back. A row nobody referenced is ignored: adding it
          // would break the full linkage `buildIncluded` checks.
          const loaded = MutableHashMap.empty<string, ResourceValue>();
          Array.forEach(rows, (batch) => {
            Array.forEach(batch, (row) => {
              const keyText = key(row);
              if (
                !MutableHashMap.has(levelIdentifiers, keyText) ||
                MutableHashMap.has(known, keyText) ||
                MutableHashMap.has(loaded, keyText)
              )
                return;
              MutableHashMap.set(loaded, keyText, row);
            });
          });

          // Emit in walk order, not in whichever order the batches completed.
          Array.forEach(MutableHashMap.keys(levelIdentifiers), (text) => {
            const resource = Option.getOrUndefined(MutableHashMap.get(loaded, text));
            if (resource === undefined) return;
            MutableHashMap.set(known, text, resource);
            included.push(resource);
          });

          // Step. A branch's parents are the resources its keys resolved to —
          // whether this level loaded them or an earlier one did — so a shared
          // prefix costs no second query and a diamond is traversed once.
          const next: Array<Level> = [];
          Array.forEach(branches, (branch) => {
            const parents = branch.keys.flatMap((text) => {
              return Array.fromOption(MutableHashMap.get(known, text));
            });
            if (Array.isReadonlyArrayNonEmpty(parents)) next.push({ nodes: branch.nodes, parents });
          });
          level = next;
        }),
      step: () => undefined,
    });

    return included;
  });

/**
 * Resolves the `included` member of a compound document: walks the requested
 * §7.1 include paths from the primary data, loading each level through the
 * given per-type batch loaders.
 *
 * This is the runtime half of `?include=` — the part
 * {@link buildIncluded} assumes has already happened — as a plain `Effect` a
 * handler composes. There is no service to provide and no runtime to set up:
 * the loaders are ordinary functions in a record, so the same call serves one
 * primary resource and a whole page of them.
 *
 * What it guarantees:
 *
 * - **One level at a time, across the whole primary set.** Every parent's
 *   references for the current segment are collected first, then handed to the
 *   loaders as a single batch per type. `author.company` over a 50-article page
 *   is two loader calls, not a hundred — the N+1 this exists to prevent.
 * - **One bucket keyed `(type, id)`.** `included` is a set of resources, not of
 *   references: two paths or two rows reaching the same resource contribute it
 *   once, a shared path prefix costs no second query, and a resource already in
 *   the primary `data` is never duplicated into `included`.
 * - **Emission order is walk order**, so `get` and `list` agree and the array
 *   is stable across runs whatever order the batches complete in.
 * - **Cycles terminate.** A graph that loops (articles → comments → articles)
 *   revisits resources the document already holds, which are never re-loaded,
 *   so the walk is bounded by the paths, then by `depth`.
 * - **An unresolvable reference is dropped, not a failure.** A type with no
 *   target, an id the batch didn't return, a row the viewer may not see: all
 *   are normal outcomes, and simply absent from `included`. A loader's own
 *   failure propagates and fails the document.
 * - **`Option.none()` when nothing was requested** (`paths` is
 *   `Option.none()`), so the caller omits the member. An empty array is the
 *   different statement
 *   "your walk resolved to nothing" — including for an empty `paths`, which is
 *   a bare `?include=`: the request carried `include` — and {@link data} /
 *   {@link collection} emit it as `included: []`, because §Fetching Includes
 *   requires the key in every response to a request carrying `include`.
 *
 * **Full linkage holds by construction — for the array this returns.** Every
 * member is reached *through* the linkage of the primary data the walk started
 * from, or of a member before it. Handed unchanged to {@link data} or
 * {@link collection} with that same primary data, {@link buildIncluded}'s
 * check is a guard over the resolver's own output rather than a live
 * constraint. The guarantee covers what the walk produces, not the document a
 * builder then emits, so it no longer holds when:
 *
 * - an `onResource` transform removes or rewrites `relationships`. The check
 *   walks the transformed resources the document emits, from the primary
 *   data, so stripping the primary data's `relationships` orphans every member
 *   reachable only through them, and stripping a member's orphans every member
 *   reachable only through it — however many hops on. A member other members
 *   still reference is orphaned all the same once the walk cannot reach it: a
 *   cycle of members, or a member that references itself, does not link
 *   itself to the document.
 *   {@link withMeta} leaves `relationships` alone; {@link project} drops the
 *   relationships its fieldset does not name, which the check exempts, as
 *   the spec does (§Compound Documents); {@link transform} is
 *   unconstrained;
 * - the array is edited: a member taken out can orphan everything reachable
 *   only through it, and a resource added was never reached at all;
 * - the builder is given different primary data from the resources the walk
 *   started from.
 *
 * So a resolver-built document is not, by itself, a reason to pass
 * `checkLinkage: false`: keep the check on unless you know none of these
 * applies.
 *
 * A `paginated` relationship carries no inline linkage, so it contributes
 * nothing to a walk; its members are reachable only through the `related` link,
 * which is why they are excluded from `?include=` paths to begin with.
 *
 * @example
 * ```ts
 * import { Effect, Option, Schema } from "effect"
 * import { Handlers, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * const people = [
 *   Person.make({ id: Person.Id.make("9"), attributes: { firstName: "Dan" } }),
 *   Person.make({ id: Person.Id.make("2"), attributes: { firstName: "Tyler" } })
 * ]
 * const comments = [
 *   Comment.make({
 *     id: Comment.Id.make("5"),
 *     attributes: { body: "First!" },
 *     relationships: { author: { data: Person.ref(Person.Id.make("2")) } }
 *   })
 * ]
 * const article = Article.make({
 *   id: Article.Id.make("1"),
 *   attributes: { title: "JSON:API paints my bikeshed!" },
 *   relationships: {
 *     author: { data: Person.ref(Person.Id.make("9")) },
 *     comments: { data: [Comment.ref(Comment.Id.make("5"))] }
 *   }
 * })
 *
 * // One loader per type. Each is called once per level, with every id that
 * // level collected — so each is `WHERE id IN (…)`, never a lookup per row.
 * const targets = {
 *   people: (ids: ReadonlyArray<string>) => Effect.succeed(people.filter((p) => ids.includes(p.id))),
 *   comments: (ids: ReadonlyArray<string>) => Effect.succeed(comments.filter((c) => ids.includes(c.id)))
 * }
 *
 * const document = Effect.runSync(
 *   Handlers.resolveIncluded(article, Option.some(["author", "comments.author"]), targets).pipe(
 *     Effect.map((included) =>
 *       Handlers.data(article, { included: Option.getOrElse(included, () => []), self: "/articles/1" })
 *     )
 *   )
 * )
 *
 * document.included?.map((resource) => `${resource.type}:${resource.id}`)
 * // → ["people:9", "comments:5", "people:2"]
 * //   Three loader calls for two levels: people+comments, then people again
 * //   for the comment's author (person 9 is already in the document, so the
 * //   second people batch asks for id 2 alone).
 * ```
 *
 * @see {@link https://jsonapi.org/format/1.1/#fetching-includes}
 * @since 0.15.0
 * @category constructors
 */
export function resolveIncluded<Targets extends IncludeTargets>(
  primary: Schema.NullOr<Schema.Schema<ResourceValue | ReadonlyArray<ResourceValue>>>["Type"],
  paths: Option.Option<ReadonlyArray<string>>,
  targets: Targets,
  options?: ResolveIncludedOptions,
): Effect.Effect<
  Option.Option<ReadonlyArray<IncludeTargetResource<Targets>>>,
  IncludeTargetError<Targets>,
  IncludeTargetServices<Targets>
>;
// The implementation is typed over the loaders' errors and services alone: the
// resources they load are the ones `Targets` types as the caller's own.
export function resolveIncluded<E, Req>(
  primary: Schema.NullOr<Schema.Schema<ResourceValue | ReadonlyArray<ResourceValue>>>["Type"],
  paths: Option.Option<ReadonlyArray<string>>,
  targets: IncludeTargets<E, Req>,
  options?: ResolveIncludedOptions,
): Effect.Effect<Option.Option<ReadonlyArray<ResourceValue>>, E, Req> {
  return Option.match(paths, {
    onNone: () => Effect.succeedNone,
    onSome: (paths) =>
      Array.isReadonlyArrayEmpty(paths)
        ? Effect.succeedSome([])
        : Effect.asSome(
            resolve(
              primary === null ? [] : Array.ensure(primary),
              paths,
              targets,
              options?.concurrency ?? "unbounded",
              options?.depth ?? 3,
            ),
          ),
  });
}

/**
 * A top-level JSON:API document *value* — the shape {@link data} and
 * {@link collection} return, named so consumers can annotate their own
 * document-assembling functions instead of hand-rolling the envelope type.
 *
 * The `jsonapi` member is *conditional* on `J`, the same way `meta` is
 * conditional on `M`: it is present (and required, not optional — a builder
 * that infers `J` from an argument has one to put there) only when a caller
 * actually passed the `jsonapi` option, so the return type of
 * `Handlers.data(article, { jsonapi: Document.v1_1 })` carries
 * `jsonapi: Document.JsonApiObjectValue` and the return type of
 * `Handlers.data(article)` has no `jsonapi` member at all — no cast needed
 * either way. `included` is always declared, optional: a builder emits any
 * array it is given, so `Handlers.data(article, { included: [] })` — whose
 * literal `[]` infers `Included = never` — still reads back `included: []`.
 *
 * The type stays *conditional* on its generics so TypeScript only infers
 * `M` / `J` from arguments — never from the expected (contextual)
 * return type of a handler, which breaks down inside `pipe(Effect.map(...))`
 * chains.
 *
 * @since 0.3.0
 * @category models
 */
export type DocumentValue<
  Data,
  Included = never,
  M extends MetaValue = never,
  J extends JsonApiObjectValue = never,
> = Simplify<
  {
    readonly data: Data;
    readonly included?: ReadonlyArray<Included>;
    readonly links?: LinksValue;
  } & ([M] extends [never] ? NoMembers : { readonly meta?: M }) &
    ([J] extends [never] ? NoMembers : { readonly jsonapi: J })
>;

// The primary `data` of a document with the transform applied. `data(null)`
// has no resource to transform, so a nullable primary stays nullable.
type TransformedData<F extends TransformLambda, Res> = Res extends null
  ? null
  : Transformed<F, Res>;

// Appends a query string (no leading `?`) to a path, whichever separator the
// path needs; a path with no query is returned as is.
const withQuery = (path: string, query: string): string =>
  query === "" ? path : path.includes("?") ? `${path}&${query}` : `${path}?${query}`;

// A request's canonical query, however it was handed over.
const queryString = (query: string | ReadonlyArray<Pair>): string =>
  Predicate.isString(query) ? query : serialise(query);

// A link with a query string appended, in either link spelling.
const linkWithQuery = (link: LinkValue, query: string): LinkValue =>
  Predicate.isString(link)
    ? withQuery(link, query)
    : { ...link, href: withQuery(link.href, query) };

// The top-level links of a document: `links.self` wins over the `self`
// option, and `query` is appended to whichever `self` the document ends up
// with — a `query` with no self link to carry it is a programming error.
const buildLinks = (options: {
  readonly self?: string;
  readonly query?: string | ReadonlyArray<Pair>;
  readonly links?: LinksValue;
}): Option.Option<LinksValue> => {
  const links =
    options.self !== undefined
      ? Option.some<LinksValue>({ self: options.self, ...options.links })
      : Option.fromUndefinedOr(options.links);
  if (options.query === undefined) return links;
  const self = Option.flatMapNullishOr(links, ({ self }) => self);
  if (Option.isNone(links) || Option.isNone(self)) {
    throw declarationError(
      "Handlers.collection: `query` needs a self link to be appended to — pass `self` or `links.self`",
    );
  }
  return Option.some({
    ...links.value,
    self: linkWithQuery(self.value, queryString(options.query)),
  });
};

// `data` and `primary` are the already-transformed primary resources: the
// transform runs on them before the document is assembled, and `onResource`
// is the memoised pass shared with `included` so nothing is shaped twice.
// `asLinkage` marks `primary` as a relationship document's identifiers, which
// `included` is seeded from rather than deduplicated against;
// `originals` are the resources `primary` was shaped from.
// The options of the document builders, with their generics erased.
type DocumentOptions = NonNullable<Parameters<typeof build>[2]> & {
  readonly related?: string;
  readonly onResource?: ResourceTransform<TransformLambda>;
};

const build = (
  data: ResourceValue | ReadonlyArray<ResourceValue> | LinkageValue,
  primary: ReadonlyArray<ResourceValue>,
  options?: {
    readonly included?: ReadonlyArray<ResourceValue>;
    readonly meta?: MetaValue;
    readonly jsonapi?: JsonApiObjectValue;
    readonly self?: string;
    readonly query?: string | ReadonlyArray<Pair>;
    readonly links?: LinksValue;
    readonly checkLinkage?: boolean;
  },
  onResource?: ResourceTransform<TransformLambda>,
  asLinkage = false,
  originals: ReadonlyArray<ResourceValue> = primary,
) => {
  const links = options === undefined ? Option.none() : buildLinks(options);
  // An array — however empty, and however empty dedup against the primary
  // data leaves it — is a compound document, and keeps its `included` key:
  // §Fetching Includes requires one in every response to a request carrying
  // `include`, "even if that `included` key holds an empty array".
  // Only `undefined` (nothing was requested) omits the member.
  const included =
    options?.included === undefined
      ? undefined
      : includedFor(
          primary,
          asLinkage,
          options.included,
          {
            ...definedMember("checkLinkage", options.checkLinkage),
            ...definedMember("onResource", onResource),
          },
          originals,
        );
  return {
    data,
    ...definedMember("included", included),
    ...someMember("links", links),
    ...definedMember("meta", options?.meta),
    ...definedMember("jsonapi", options?.jsonapi),
  };
};

/**
 * Builds a single-resource document value: `{ data, included?, links?, meta?, jsonapi? }`.
 *
 * Included resources are deduplicated — against each other and against the
 * primary data — and checked for full linkage. Any `included` array, empty
 * or emptied by that dedup, is emitted (`included: []`): pass one whenever the
 * request carried `include`, and `undefined` when it did not, so the member
 * is omitted (JSON:API 1.1 §Fetching Includes).
 *
 * Pass `jsonapi` to stamp the top-level `jsonapi` object — `Document.v1_1` to
 * advertise JSON:API 1.1, or `Atomic.jsonapi` for the atomic-operations
 * extension — and the return type carries `jsonapi` (typed as
 * {@link JsonApiObjectValue}) only when you actually pass it, so no cast is
 * needed at the call site either way.
 *
 * **Not emitted by default.** A JSON:API 1.1 server arguably should advertise
 * the version it implements on every document, but defaulting it here would
 * silently add a member to every response body this library already produces
 * — a behavioural change disguised as a bug fix. Advertising the version is
 * therefore opt-in: pass `jsonapi: Document.v1_1` on the responses where you
 * want it.
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { Document, Handlers, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Tag = Resource.make("tags", { attributes: { name: Schema.NonEmptyString } })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.one(() => Person),
 *     tags: Relationship.many(() => Tag)
 *   }
 * })
 *
 * const author = Person.make({
 *   id: Person.Id.make("9"),
 *   attributes: { firstName: "Dan", lastName: "Gebhardt" }
 * })
 *
 * // in a handler — `handlers` comes from HttpApiBuilder.group, `loadArticle` from your data layer
 * const fetchHandler = (
 *   handlers: {
 *     handle: (
 *       name: string,
 *       handler: (request: {
 *         readonly params: { readonly id: string }
 *         readonly query: { readonly include?: ReadonlyArray<string> }
 *       }) => Effect.Effect<unknown>
 *     ) => void
 *   },
 *   loadArticle: (id: string) => Effect.Effect<typeof Article.Type>
 * ) =>
 *   // build a single-resource response document
 *   handlers.handle("fetch", ({ params, query }) =>
 *     loadArticle(params.id).pipe(
 *       Effect.map((article) =>
 *         Handlers.data(article, {
 *           // `undefined` without `?include=` (no `included` member); `[]`
 *           // when it named nothing that resolved (`included: []`)
 *           included:
 *             query.include === undefined ? undefined : query.include.includes("author") ? [author] : [],
 *           jsonapi: Document.v1_1,
 *           self: `/articles/${article.id}`
 *         })
 *       )
 *     )
 *   )
 * ```
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Handlers, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * const article = Article.make({
 *   id: Article.Id.make("1"),
 *   attributes: { title: "Hi", body: "…" },
 *   relationships: { author: { data: { type: "people", id: Person.Id.make("9") } } }
 * })
 * const author = Person.make({ id: Person.Id.make("9"), attributes: { firstName: "Dan", lastName: "Gebhardt" } })
 *
 * // `onResource` is one pass over every resource the document carries — the
 * // primary data and every `included` member — so a sparse fieldset cannot
 * // shape one slot and miss the other.
 * const document = Handlers.data(article, {
 *   included: [author],
 *   onResource: Handlers.project({ articles: ["title"], people: ["firstName"] })
 * })
 *
 * console.log(document.data.attributes)           // → { title: "Hi" }
 * console.log(document.included?.[0]?.attributes) // → { firstName: "Dan" }
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function data<
  Res extends Schema.NullOr<Schema.Schema<ResourceValue>>["Type"],
  const Included extends ResourceValue = never,
  const M extends MetaValue = never,
  const J extends JsonApiObjectValue = never,
  F extends TransformLambda = IdentityLambda,
>(
  resource: Res,
  options?: {
    /**
     * The compound document's members. An array — even `[]` — emits
     * `included`; `undefined` omits it. Pass an array whenever the request
     * carried `include` (JSON:API 1.1 §Fetching Includes).
     */
    readonly included?: ReadonlyArray<Included>;
    readonly meta?: M;
    /** The top-level `jsonapi` object, e.g. `Document.v1_1`. Omitted by default. */
    readonly jsonapi?: J;
    readonly self?: string;
    readonly links?: LinksValue;
    /**
     * Applied to every resource the document carries — the primary resource
     * and every deduplicated `included` member — exactly once each. See
     * {@link ResourceTransform}, {@link project} and {@link withMeta}.
     *
     * @since 0.15.0
     */
    readonly onResource?: ResourceTransform<F>;
    /**
     * `false` skips the full-linkage check, which is on by default. The check
     * runs on the resources the document emits, after dedup and `onResource`,
     * so `included` from {@link resolveIncluded} is not on its own a reason to
     * skip it: a transform that touches `relationships` can orphan members the
     * resolver linked. Skip it only when you know every emitted `included`
     * member is reachable from the emitted primary data.
     */
    readonly checkLinkage?: boolean;
  },
): DocumentValue<TransformedData<F, Res>, Transformed<F, Included>, M, J>;
// Erased: `build` emits each member exactly when its option was passed, as
// `DocumentValue` types it.
export function data(
  resource: Schema.NullOr<Schema.Schema<ResourceValue>>["Type"],
  options?: DocumentOptions,
): ReturnType<typeof build> {
  const onResource = options?.onResource === undefined ? undefined : memoise(options.onResource);
  const primary =
    resource === null
      ? null
      : onResource === undefined
        ? resource
        : transformedResource(onResource, resource);
  return build(
    primary,
    primary === null ? [] : [primary],
    options,
    onResource,
    false,
    resource === null ? [] : [resource],
  );
}

/**
 * Builds a collection document value: `{ data: [...], included?, links?, meta?, jsonapi? }`.
 *
 * Included resources are deduplicated — against each other and against the
 * primary data — and checked for full linkage. As with {@link data}, any
 * `included` array is emitted, even empty — a heterogeneous collection whose
 * every include candidate is already a hit answers `included: []` — and
 * `undefined` omits the member.
 *
 * JSON:API 1.1 requires a collection's `self` link to carry the query
 * parameters the client provided. Pass `query` — the request's canonical
 * query, from `Query.canonicalPairs(listQuery)(query)` or the
 * `Query.canonical(listQuery)(query)` string — and it is appended to the
 * document's `self` link, whether that is the `self` option or `links.self`
 * (which wins when both are given); `query` without either throws. A
 * paginated collection gets that for free from the link builders' own
 * `query` option instead ({@link offsetPaginationLinks}): pass the pairs
 * there, not here.
 *
 * As with {@link data}, `jsonapi` (e.g. `Document.v1_1`) is only emitted, and
 * only narrows into the return type, when you pass it — see {@link data} for
 * why it is opt-in rather than a default.
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { Document, Handlers, Query, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String }
 * })
 * const listQuery = Query.schema(Article, { sort: true, page: Query.Page.Offset })
 *
 * const total = 42
 * const page = [
 *   Article.make({ id: Article.Id.make("1"), attributes: { title: "Hi", body: "..." } })
 * ]
 *
 * // build a paginated collection response document in a handler (`handlers`
 * // comes from HttpApiBuilder.group)
 * const listHandler = (handlers: {
 *   handle: (
 *     name: string,
 *     handler: (request: { readonly query: typeof listQuery.Type }) => Effect.Effect<unknown>
 *   ) => void
 * }) =>
 *   handlers.handle("list", ({ query }) =>
 *     Effect.succeed(
 *       Handlers.collection(page, {
 *         meta: { total },
 *         links: Handlers.offsetPaginationLinks("/articles", query.page ?? {}, total, {
 *           query: Query.canonicalPairs(listQuery)(query)
 *         })
 *       })
 *     )
 *   )
 *
 * // …or, unpaginated, the canonical query on the collection's own `self` link,
 * // advertising the JSON:API version this server implements
 * Handlers.collection(page, {
 *   jsonapi: Document.v1_1,
 *   self: "/articles",
 *   query: Query.canonicalPairs(listQuery)({ sort: [{ field: "title", direction: "desc" }] })
 * })
 * // → { data: [...], links: { self: "/articles?sort=-title" }, jsonapi: { version: "1.1" } }
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function collection<
  Res extends ResourceValue,
  const Included extends ResourceValue = never,
  const M extends MetaValue = never,
  const J extends JsonApiObjectValue = never,
  F extends TransformLambda = IdentityLambda,
>(
  resources: ReadonlyArray<Res>,
  options?: {
    /**
     * The compound document's members. An array — even `[]` — emits
     * `included`; `undefined` omits it. Pass an array whenever the request
     * carried `include` (JSON:API 1.1 §Fetching Includes).
     */
    readonly included?: ReadonlyArray<Included>;
    readonly meta?: M;
    /** The top-level `jsonapi` object, e.g. `Document.v1_1`. Omitted by default. */
    readonly jsonapi?: J;
    readonly self?: string;
    /**
     * The request's canonical query — `Query.canonicalPairs(schema)(query)`
     * or the `Query.canonical(schema)(query)` string — appended to the
     * document's `self` link (`self`, or `links.self`); throws without one.
     *
     * @since 0.13.0
     */
    readonly query?: string | ReadonlyArray<Pair>;
    readonly links?: LinksValue;
    /**
     * Applied to every resource the document carries — each member of `data`
     * and every deduplicated `included` member — exactly once each. See
     * {@link ResourceTransform}, {@link project} and {@link withMeta}.
     *
     * @since 0.15.0
     */
    readonly onResource?: ResourceTransform<F>;
    /**
     * `false` skips the full-linkage check, which is on by default. The check
     * runs on the resources the document emits, after dedup and `onResource`,
     * so `included` from {@link resolveIncluded} is not on its own a reason to
     * skip it: a transform that touches `relationships` can orphan members the
     * resolver linked. Skip it only when you know every emitted `included`
     * member is reachable from the emitted primary data.
     */
    readonly checkLinkage?: boolean;
  },
): DocumentValue<ReadonlyArray<Transformed<F, Res>>, Transformed<F, Included>, M, J>;
// Erased: `build` emits each member exactly when its option was passed, as
// `DocumentValue` types it.
export function collection(
  resources: ReadonlyArray<ResourceValue>,
  options?: DocumentOptions,
): ReturnType<typeof build> {
  const onResource = options?.onResource === undefined ? undefined : memoise(options.onResource);
  const primary = mapResources(resources, onResource);
  return build(primary, primary, options, onResource, false, resources);
}

// ---------------------------------------------------------------------------
// Relationship linkage & links
// ---------------------------------------------------------------------------

/**
 * Options for {@link relationshipLink}, {@link relatedLink} and
 * {@link paginatedRelationship}.
 *
 * @since 0.23.0
 * @category models
 */
export interface LinkOptions {
  /**
   * A prefix the api is mounted under, such as `/api/v1` or
   * `https://example.com/api`, written before the path as given (a trailing
   * `/` is dropped). Defaults to none: a root-relative path.
   *
   * @since 0.23.0
   */
  readonly base?: string;
}

// Each segment is percent-encoded, so an id carrying `/`, `?`, `#`, `%` or a
// space names the one path segment the router decodes back from `:id`.
const linkPath = (segments: ReadonlyArray<string>, options?: LinkOptions): string =>
  `${(options?.base ?? "").replace(/\/$/, "")}/${segments.map(encodeURIComponent).join("/")}`;

// The URL a resource's own `links.self` names, in either link spelling.
const Linked = Schema.Struct({
  links: Schema.Struct({
    self: Schema.Union([Schema.String, Schema.Struct({ href: Schema.String })]),
  }),
});
const isLinked = Schema.is(Linked);

const selfHref = (resource: ResourceValue): Option.Option<string> => {
  if (!isLinked(resource)) return Option.none();
  const { self } = resource.links;
  return Option.some(Predicate.isString(self) ? self : self.href);
};

/**
 * The canonical relationship-endpoint URL:
 * `/<type>/<id>/relationships/<name>`, each segment percent-encoded, under
 * `options.base` when given.
 *
 * @example
 * ```ts
 * import { Handlers } from "@thomasfosterau/effect-jsonapi"
 * import { strictEqual } from "node:assert"
 *
 * strictEqual(
 *   Handlers.relationshipLink("articles", "a/b?c", "author"),
 *   "/articles/a%2Fb%3Fc/relationships/author"
 * )
 * strictEqual(
 *   Handlers.relationshipLink("articles", "1", "author", { base: "/api/v1" }),
 *   "/api/v1/articles/1/relationships/author"
 * )
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const relationshipLink = (
  type: string,
  id: string,
  name: string,
  options?: LinkOptions,
): string => linkPath([type, id, "relationships", name], options);

/**
 * A `308 Permanent Redirect` to `location`, with no body: what a handler
 * returns, in place of a document, to send a client from a supertype's address
 * to the instance's own.
 *
 * Under a `Resource.family`, an instance keeps one canonical URL, the
 * one its resource object's `type` names, while a family's address still
 * resolves: `GET /nodes/1` answers with a redirect to `/people/1` when node 1
 * is a person. 308 keeps the method and body, and a client derived by
 * `Client.make` follows it, decoding the member's document against the
 * family endpoint's own. `location` is sent as given, so pass the member's
 * `links.self` when it carries one.
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { Handlers, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Node = Resource.make("nodes", { attributes: { name: Schema.NonEmptyString } })
 * const Person = Resource.extend(Node, "people", { inheritId: true })
 * const AnyNode = Resource.family(Node, [Node, Person])
 *
 * // The handler of `Endpoint.polymorphic(AnyNode)`: a node is served here, any
 * // other member is sent to its own address.
 * const getNode = (id: string, instanceType: string) =>
 *   Effect.succeed(
 *     instanceType === AnyNode.type
 *       ? Handlers.data(Node.make({ id: Node.Id.make(id), attributes: { name: "n" } }))
 *       : Handlers.redirect(`/${instanceType}/${id}`)
 *   )
 *
 * const response = Effect.runSync(getNode("1", Person.type))
 * console.log("status" in response && response.status) // 308
 * ```
 *
 * @since 0.23.0
 * @category constructors
 */
export const redirect = (location: string): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.empty({ status: 308, headers: { location } });

// ---------------------------------------------------------------------------
// Asynchronous processing — 202, 200 while pending, 303 when done
// ---------------------------------------------------------------------------

/**
 * Options of {@link pending} and {@link accepted}.
 *
 * @since 0.34.0
 * @category models
 */
export interface JobOptions<J extends JsonApiObjectValue = never> {
  /**
   * When the client should ask again: `Retry-After`, in whole seconds,
   * rounded up. Omitted by default.
   */
  readonly retryAfter?: Duration.Input;
  /** The top-level `jsonapi` object, as {@link data} takes it. */
  readonly jsonapi?: J;
}

/**
 * The headers of a {@link pending} answer.
 *
 * @since 0.34.0
 * @category models
 */
export interface PendingHeaders {
  readonly "retry-after"?: number;
}

/**
 * The headers of an {@link accepted} answer.
 *
 * @since 0.34.0
 * @category models
 */
export interface AcceptedHeaders extends PendingHeaders {
  readonly "content-location": string;
}

const retryAfter = (options?: JobOptions<JsonApiObjectValue>): PendingHeaders =>
  definedMember(
    "retry-after",
    options?.retryAfter === undefined
      ? undefined
      : Math.ceil(Duration.toSeconds(Duration.fromInputUnsafe(options.retryAfter))),
  );

function jobDocument<Job extends ResourceValue, J extends JsonApiObjectValue>(
  job: Job,
  options?: JobOptions<J>,
): DocumentValue<Job, never, never, J>;
// Erased: `data` with no transform leaves the job as it is.
function jobDocument(job: ResourceValue, options?: JobOptions<JsonApiObjectValue>) {
  return data(job, definedMember("jsonapi", options?.jsonapi));
}

/**
 * Accepts a creation to finish later: the 202 of an `Endpoint.create`
 * declared `async`, with the job's document and its URL in
 * `Content-Location`. That URL is the job's own `links.self` when it carries
 * one, else `/<type>/<id>` under `options.base`.
 *
 * Save the job before answering: the client may ask for it at once. Doing
 * the work, and recording its outcome on the job, is the application's.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert"
 * import { DateTime, Schema } from "effect"
 * import { Handlers, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const ExportJob = Resource.job("export-jobs", { attributes: { progress: Schema.Finite } })
 *
 * const job = ExportJob.make({
 *   id: ExportJob.Id.make("7"),
 *   attributes: { progress: 0, status: "pending", createdAt: DateTime.makeUnsafe(0) }
 * })
 *
 * deepStrictEqual(Handlers.accepted(job, { retryAfter: "2 seconds" }).headers, {
 *   "content-location": "/export-jobs/7",
 *   "retry-after": 2
 * })
 * ```
 *
 * @since 0.34.0
 * @category constructors
 */
export const accepted = <Job extends ResourceValue, const J extends JsonApiObjectValue = never>(
  job: Job,
  options?: JobOptions<J> & LinkOptions,
): HttpApiSchema.withHeaders<DocumentValue<Job, never, never, J>, AcceptedHeaders> =>
  HttpApiSchema.withHeaders({
    body: jobDocument(job, options),
    headers: {
      "content-location": Option.getOrElse(selfHref(job), () =>
        linkPath([job.type, job.id], options),
      ),
      ...retryAfter(options),
    },
  });

/**
 * A job whose work is unfinished: the 200 of an `Endpoint.get` declared with
 * a `completion`, optionally saying when to ask again. Answer a job that
 * failed this way too, with its `status` as `failed`.
 *
 * @since 0.34.0
 * @category constructors
 */
export const pending = <Job extends ResourceValue, const J extends JsonApiObjectValue = never>(
  job: Job,
  options?: JobOptions<J>,
): HttpApiSchema.withHeaders<DocumentValue<Job, never, never, J>, PendingHeaders> =>
  HttpApiSchema.withHeaders({ body: jobDocument(job, options), headers: retryAfter(options) });

/**
 * A job whose work is done: the 303 See Other of an `Endpoint.get` declared
 * with a `completion`, its `Location` the canonical URL of the resource the
 * work produced, `/<type>/<id>` under `options.base`.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert"
 * import { Schema } from "effect"
 * import { Handlers, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Report = Resource.make("reports", { attributes: { title: Schema.String } })
 *
 * strictEqual(Handlers.completed(Report, "1").headers.location, "/reports/1")
 * ```
 *
 * @since 0.34.0
 * @category constructors
 */
export const completed = (
  resource: { readonly type: string },
  id: string,
  options?: LinkOptions,
): HttpApiSchema.withHeaders<void, { readonly location: string }> =>
  HttpApiSchema.withHeaders({
    body: undefined,
    headers: { location: linkPath([resource.type, id], options) },
  });

/**
 * The canonical related-resource URL: `/<type>/<id>/<name>`, each segment
 * percent-encoded, under `options.base` when given.
 *
 * @since 0.1.0
 * @category constructors
 */
export const relatedLink = (
  type: string,
  id: string,
  name: string,
  options?: LinkOptions,
): string => linkPath([type, id, name], options);

// ---------------------------------------------------------------------------
// links — resource and relationship links from the route table
// ---------------------------------------------------------------------------

// The href of a route whose only path parameter is `:id`, with `id` (percent-
// encoded) in its place; literal segments are kept as declared.
const expandRoute = (path: string, id: string, options?: LinkOptions): string =>
  `${(options?.base ?? "").replace(/\/$/, "")}${path
    .split("/")
    .map((segment) => (segment === ":id" ? encodeURIComponent(id) : segment))
    .join("/")}`;

const takesOnlyId = (path: string): boolean => {
  const params = path.split("/").filter((segment) => segment.startsWith(":"));
  return params.length === 1 && params[0] === ":id";
};

// Each generated link that the existing `links` member doesn't already carry
// is added; a link the handler set always wins.
const fillLinks = (
  existing: Option.Option<object>,
  generated: Record.ReadonlyRecord<string, Option.Option<string>>,
): Option.Option<object> => {
  const current = Option.getOrElse(existing, () => ({}));
  const added = Record.getSomes(
    Record.map(generated, (href, key) =>
      Predicate.hasProperty(current, key) ? Option.none() : href,
    ),
  );
  return Record.isEmptyRecord(added) ? Option.none() : Option.some({ ...current, ...added });
};

const linksMember = (links: { readonly links?: unknown }): Option.Option<object> =>
  Option.filter(Option.fromUndefinedOr(links.links), Predicate.isObject);

/**
 * Fills the top-level `links.self` of the document a handler answers with
 * the URL of the request it answers, the link that "generated the current
 * response document" (JSON:API §Top Level): its path and query as the client
 * sent them. A `self` the handler set is kept, and a handler that answers
 * with no document (a 204) is left as it is. Pipe a handler's effect through
 * it; the request is the `HttpServerRequest` `HttpApiBuilder` provides.
 *
 * `base` prefixes the request's path, e.g. `https://example.com` for
 * absolute links; the default is the root-relative path.
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { HttpServerRequest } from "effect/http"
 * import { Handlers, Resource } from "@thomasfosterau/effect-jsonapi"
 * import { deepStrictEqual } from "node:assert"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.String } })
 * const article = Article.make({ id: Article.Id.make("1"), attributes: { title: "Hi" } })
 *
 * const answer = Effect.succeed(Handlers.data(article)).pipe(
 *   Handlers.withSelfLink({ base: "https://example.com" }),
 *   Effect.provideService(
 *     HttpServerRequest.HttpServerRequest,
 *     HttpServerRequest.fromWeb(new Request("http://localhost/articles/1?include=author"))
 *   )
 * )
 * deepStrictEqual(Effect.runSync(answer).links, {
 *   self: "https://example.com/articles/1?include=author"
 * })
 * ```
 *
 * @since 0.25.0
 * @category combinators
 */
export const withSelfLink =
  (options?: LinkOptions) =>
  <A, E, R>(
    self: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R | HttpServerRequest.HttpServerRequest> =>
    Effect.filterOrElse(
      self,
      (document) => !Predicate.isObject(document),
      (document) =>
        Effect.map(Effect.service(HttpServerRequest.HttpServerRequest), (request) =>
          Option.match(
            fillLinks(
              Option.filter(
                Option.fromUndefinedOr(
                  Predicate.hasProperty(document, "links") ? document.links : undefined,
                ),
                Predicate.isObject,
              ),
              {
                self: Option.some(`${(options?.base ?? "").replace(/\/$/, "")}${request.url}`),
              },
            ),
            {
              onNone: () => document,
              // SAFETY: only the `links` member changes, gaining a `self`
              // the document's own `links` schema declares.
              onSome: (links): A => Object.assign({}, document, { links }),
            },
          ),
        ),
    );

/**
 * An `onResource` transform that fills each resource's `links.self` and each
 * relationship's `links.self` / `links.related` from the routes `api`
 * declares, so no handler writes a link by hand and none drifts from the
 * route that serves it.
 *
 * A resource of type `T` gets the path of the `Endpoint.get` serving `T`; a
 * relationship `name` gets its `Endpoint.getRelationship` as `self` and its
 * `Endpoint.related` as `related`. A link is generated only when that
 * endpoint is declared, so a relationship `self` never promises a route the
 * api doesn't serve, and a custom `path` or a group / api prefix is followed
 * as declared. A link the handler already set is kept, never overwritten.
 *
 * Every resource in the document is filled, `included` too. `base` prefixes
 * each path, e.g. `https://example.com` for absolute links; the default is a
 * root-relative path. Combine it with another transform through
 * {@link compose}.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { HttpApi } from "effect/http-api"
 * import { Endpoint, Group, Handlers, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 * import { deepStrictEqual } from "node:assert"
 *
 * const Person = Resource.make("people", { attributes: { name: Schema.String } })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.String },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 * const Api = HttpApi.make("blog").add(
 *   Group.make(
 *     Article,
 *     Endpoint.get(Article),
 *     Endpoint.related(Article, "author"),
 *     Endpoint.getRelationship(Article, "author")
 *   )
 * )
 *
 * const article = Article.make({
 *   id: Article.Id.make("1"),
 *   attributes: { title: "Hi" },
 *   relationships: { author: { data: { type: "people", id: Person.Id.make("9") } } }
 * })
 * const document = Handlers.data(article, { onResource: Handlers.links(Api) })
 *
 * deepStrictEqual(document.data.links, { self: "/articles/1" })
 * deepStrictEqual(document.data.relationships?.author.links, {
 *   self: "/articles/1/relationships/author",
 *   related: "/articles/1/author"
 * })
 * ```
 *
 * @since 0.24.0
 * @category constructors
 */
export function links<ApiId extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  options?: LinkOptions,
): ResourceTransform;
export function links(api: HttpApi.Top, options?: LinkOptions): ResourceTransform {
  const routes = HashMap.fromIterable(
    Record.values(api.groups).flatMap((group) =>
      Record.values(group.endpoints).flatMap((endpoint) =>
        Option.match(Context.getOption(endpoint.annotations, LinkRoutes), {
          onNone: () => [],
          onSome: (key): ReadonlyArray<readonly [string, string]> =>
            takesOnlyId(endpoint.path) ? [[key, endpoint.path]] : [],
        }),
      ),
    ),
  );
  const href = (key: string, id: string): Option.Option<string> =>
    Option.map(HashMap.get(routes, key), (path) => expandRoute(path, id, options));
  return transform((resource) => {
    const self = fillLinks(linksMember(resource), {
      self: href(resourceSelf(resource.type), resource.id),
    });
    const relationships = Option.map(Option.fromUndefinedOr(resource.relationships), (members) =>
      Record.map(members, (member, name) =>
        Option.match(
          fillLinks(linksMember(member), {
            self: href(relationshipSelf(resource.type, name), resource.id),
            related: href(relationshipRelated(resource.type, name), resource.id),
          }),
          { onNone: () => member, onSome: (filled) => ({ ...member, links: filled }) },
        ),
      ),
    );
    return {
      ...resource,
      ...Option.match(self, { onNone: () => ({}), onSome: (filled) => ({ links: filled }) }),
      ...Option.match(relationships, {
        onNone: () => ({}),
        onSome: (filled) => ({ relationships: filled }),
      }),
    };
  });
}

/**
 * Builds the relationship object value for a `paginated` relationship: no
 * inline `data`, just the required `related` link (`/<type>/<id>/<name>`) and,
 * by default, the relationship endpoint (`/<type>/<id>/relationships/<name>`)
 * as `self`.
 *
 * A relationship's `self` link is a promise that the server answers it
 * (JSON:API §Fetching Relationships), so advertise it only when the API
 * declares that endpoint — `Endpoint.getRelationship` for this relationship.
 * The `self` option controls it:
 *
 * - omitted: `self` is `/<type>/<id>/relationships/<name>`;
 * - a string: `self` is that string, verbatim — for a relationship endpoint
 *   served at another path, or an absolute URL. It is not validated: any
 *   string, the empty string included, is written as given;
 * - `false`: no `self` member, for an API that declares no relationship
 *   endpoint for this relationship.
 *
 * `related` is always written: `/<type>/<id>/<name>` by default, or the
 * `related` option verbatim. The `self` option never changes it, so a custom
 * `self` under another prefix (say `/v2/…`) needs a matching `related`, or
 * pass `base` to put both defaults under the prefix. It is the only way to
 * reach a paginated relationship's members. The default links percent-encode
 * each segment, as {@link relationshipLink} does.
 *
 * The option only shapes the relationship object. The pagination links of the
 * relationship endpoint's own response (`first`/`next`/`prev`/`last`) are built
 * by its handler, from whatever path it serves, with {@link offsetPaginationLinks}
 * and its siblings; nothing here feeds them.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Handlers, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String }
 * })
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString },
 *   relationships: { articles: Relationship.paginated(() => Article) }
 * })
 *
 * const id = Person.Id.make("9")
 * const attributes = { firstName: "Dan", lastName: "Gebhardt" }
 *
 * // The API declares `Endpoint.getRelationship(Person, "articles")`:
 * Person.make({
 *   id,
 *   attributes,
 *   relationships: {
 *     articles: Handlers.paginatedRelationship("people", id, "articles")
 *     // → { links: { self: "/people/9/relationships/articles",
 *     //              related: "/people/9/articles" } }
 *   }
 * })
 *
 * // The API declares no relationship endpoint for `articles`:
 * const linksOnly = Handlers.paginatedRelationship("people", id, "articles", { self: false })
 * console.log(linksOnly) // { links: { related: "/people/9/articles" } }
 * Person.make({ id, attributes, relationships: { articles: linksOnly } })
 *
 * // The relationship endpoint is served at another path:
 * console.log(
 *   Handlers.paginatedRelationship("people", id, "articles", {
 *     self: "/v2/people/9/relationships/articles"
 *   }).links.self
 * ) // "/v2/people/9/relationships/articles"
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function paginatedRelationship<const Self extends string | false = never>(
  type: string,
  id: string,
  name: string,
  options?: {
    /**
     * The relationship's `self` link: omit it for
     * `/<type>/<id>/relationships/<name>`, pass a string to use that path
     * verbatim (not validated), or
     * `false` to leave `self` out — for an API that does not declare the
     * relationship endpoint.
     *
     * @since 0.17.0
     */
    readonly self?: Self;
    /**
     * The relationship's `related` link, verbatim (not validated): for a
     * related endpoint served at another path. Omit it for
     * `/<type>/<id>/<name>`.
     *
     * @since 0.23.0
     */
    readonly related?: string;
    /**
     * A prefix both default links are written under, as in
     * {@link LinkOptions}. A `self` or `related` string is used as given.
     *
     * @since 0.23.0
     */
    readonly base?: string;
  },
): PaginatedRelationshipValue<Self>;
// Erased: the `self` link is left out exactly for `self: false`, as
// `PaginatedRelationshipValue` types it.
export function paginatedRelationship(
  type: string,
  id: string,
  name: string,
  options?: { readonly self?: string | false; readonly related?: string; readonly base?: string },
): PaginatedRelationshipValue<string | false> {
  const self = options?.self ?? relationshipLink(type, id, name, options);
  const related = options?.related ?? relatedLink(type, id, name, options);
  return self === false ? { links: { related } } : { links: { self, related } };
}

// The relationship object `paginatedRelationship` builds: no `self` link for
// `self: false`, the default or given `self` link otherwise — `never` (the
// option omitted) included, which a bare `Self extends false` would
// distribute to `never`.
type PaginatedRelationshipValue<Self extends string | false> = [Self] extends [never]
  ? { readonly links: { readonly self: string; readonly related: string } }
  : Self extends false
    ? { readonly links: { readonly related: string } }
    : { readonly links: { readonly self: string; readonly related: string } };

/**
 * The linkage shapes accepted by {@link linkage}: one identifier (to-one),
 * `null` (empty to-one), or an identifier array (to-many).
 *
 * @since 0.1.0
 * @category models
 */
export type LinkageValue = Schema.NullOr<
  Schema.Schema<ResourceIdentifierValue | ReadonlyArray<ResourceIdentifierValue>>
>["Type"];

// The builder's return type is conditional on its generics for the same
// reason as `DocumentValue` above.
// `included` is typed only when the builder is handed one, so a plain linkage
// document's type is what it was before compound relationship documents.
type LinkageDocumentValue<
  Data,
  M extends MetaValue,
  J extends JsonApiObjectValue = never,
  Included = never,
> = Simplify<
  { readonly data: Data; readonly links?: LinksValue } & ([Included] extends [never]
    ? unknown
    : { readonly included?: ReadonlyArray<Included> }) &
    ([M] extends [never] ? NoMembers : { readonly meta?: M }) &
    ([J] extends [never] ? NoMembers : { readonly jsonapi: J })
>;

// A transform applies to the *identifiers* a linkage document carries, one by
// one; the mapped type keeps a tuple a tuple.
type TransformedLinkage<F extends TransformLambda, Data> = Data extends null
  ? null
  : Data extends ReadonlyArray<ResourceIdentifierValue>
    ? { readonly [K in keyof Data]: Transformed<F, Data[K]> }
    : Transformed<F, Data>;

// A linkage document's top-level links: `self` and `related`, then `links`.
const linkageLinks = (options?: {
  readonly self?: string;
  readonly related?: string;
  readonly links?: LinksValue;
}): Option.Option<LinksValue> =>
  options?.self === undefined && options?.related === undefined
    ? Option.fromUndefinedOr(options?.links)
    : Option.some({
        ...definedMember("self", options.self),
        ...definedMember("related", options.related),
        ...options.links,
      });

// The linkage with the transform applied to each identifier.
const applyToLinkage = (
  data: LinkageValue,
  onResource?: ResourceTransform<TransformLambda>,
): LinkageValue =>
  onResource === undefined || data === null
    ? data
    : isIdentifier(data)
      ? transformedResource(onResource, data)
      : mapResources(data, onResource);

/**
 * Builds a relationship-linkage document value — what relationship-endpoint
 * handlers (`fetchRelationship` / `updateRelationship` / `addRelationship`)
 * return: `{ data, included?, links?, meta?, jsonapi? }` where `data` is
 * resource linkage.
 *
 * Pass `included` to build a compound relationship document — the answer to
 * `GET /articles/1/relationships/comments?include=comments.author` on an
 * `Endpoint.getRelationship` declaring `include`. As with {@link data}, an
 * array — even `[]` — emits the member, and `undefined` omits it. The members
 * go through {@link buildIncluded} with the linkage as its primary data:
 * they are deduplicated against each other but not against the identifiers
 * (an identifier is not a resource object, so `comments:5` in `data` and in
 * `included` is no duplicate), and full linkage is checked from the
 * identifiers themselves — each member must be one the linkage names or be
 * reachable from one through other members' relationships. Empty linkage
 * (`null`, `[]`) reaches nothing, so any member then fails the check. On a
 * `paginated` relationship the identifiers are one page, so the check holds
 * `included` to that page: a resource only another page names fails it.
 *
 * As with {@link data}, `jsonapi` is only emitted, and only narrows into the
 * return type, when you pass it — see {@link data} for why it is opt-in.
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { Handlers, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.one(() => Person),
 *     comments: Relationship.many(() => Comment)
 *   }
 * })
 *
 * // in a handler — `handlers` comes from HttpApiBuilder.group, `loadArticle` from your data layer
 * const relationshipHandler = (
 *   handlers: {
 *     handle: (
 *       name: string,
 *       handler: (request: { readonly params: { readonly id: string } }) => Effect.Effect<unknown>
 *     ) => void
 *   },
 *   loadArticle: (id: string) => Effect.Effect<typeof Article.Type>
 * ) =>
 *   handlers.handle("commentsRelationship", ({ params }) =>
 *     loadArticle(params.id).pipe(
 *       Effect.map((article) =>
 *         Handlers.linkage(article.relationships?.comments.data ?? null, {
 *           self: Handlers.relationshipLink("articles", article.id, "comments"),
 *           related: Handlers.relatedLink("articles", article.id, "comments")
 *         })
 *       )
 *     )
 *   )
 * ```
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Handlers, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { name: Schema.NonEmptyString }
 * })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * const author = Person.make({ id: Person.Id.make("9"), attributes: { name: "Dan" } })
 * const comment = Comment.make({
 *   id: Comment.Id.make("5"),
 *   attributes: { body: "First!" },
 *   relationships: { author: { data: Person.ref(author.id) } }
 * })
 *
 * // GET /articles/1/relationships/comments?include=comments.author: the
 * // identifiers as `data`, the comments and their authors as `included`
 * const document = Handlers.linkage([Comment.ref(comment.id)], {
 *   included: [comment, author],
 *   self: Handlers.relationshipLink("articles", "1", "comments")
 * })
 *
 * console.log(document.data)                     // → [ { type: "comments", id: "5" } ]
 * console.log(document.included?.map((r) => r.type)) // → [ "comments", "people" ]
 * ```
 *
 * @since 0.1.0 (`included` and `checkLinkage` since 0.18.0)
 * @category constructors
 */
export function linkage<
  const Data extends LinkageValue,
  const M extends MetaValue = never,
  const J extends JsonApiObjectValue = never,
  F extends TransformLambda = IdentityLambda,
  const Included extends ResourceValue = never,
>(
  data: Data,
  options?: {
    /**
     * The compound relationship document's members: the resources the
     * linkage names and those reached from them, for a request carrying
     * `include`. An array — even `[]` — emits `included`; `undefined` omits
     * it. Deduplicated among themselves (never against the identifiers) and
     * checked for full linkage from the identifiers ({@link buildIncluded}).
     *
     * @since 0.18.0
     */
    readonly included?: ReadonlyArray<Included>;
    /**
     * `false` skips the full-linkage check on `included`, which is on by
     * default — as on {@link data}.
     *
     * @since 0.18.0
     */
    readonly checkLinkage?: boolean;
    readonly meta?: M;
    /** The top-level `jsonapi` object, e.g. `Document.v1_1`. Omitted by default. */
    readonly jsonapi?: J;
    readonly self?: string;
    readonly related?: string;
    readonly links?: LinksValue;
    /**
     * Applied to every resource identifier the document carries, exactly once
     * each — the slot a relationship document's resources occupy (§8.4 makes
     * its primary data bare identifiers) — and to every deduplicated
     * `included` member. A fieldset projection is a no-op on an identifier,
     * which has no `attributes`; per-resource {@link withMeta} is not, and is
     * the reason the hook is here: the same resource must not describe
     * different capabilities in a relationship document than it does as an
     * `included` member elsewhere. An identifier and the `included` member it
     * names are shaped separately, each from its own value.
     *
     * @since 0.15.0
     */
    readonly onResource?: ResourceTransform<F>;
  },
): LinkageDocumentValue<TransformedLinkage<F, Data>, M, J, Transformed<F, Included>>;
// Erased: `build` emits each member exactly when its option was passed, as
// `LinkageDocumentValue` types it.
export function linkage(data: LinkageValue, options?: DocumentOptions): ReturnType<typeof build> {
  const onResource = options?.onResource === undefined ? undefined : memoise(options.onResource);
  const transformed = applyToLinkage(data, onResource);
  // The identifiers are the primary data `included` is seeded from. An
  // `included` member is shaped by its own pass, not the identifiers'
  // memoised one: the two share a `(type, id)` but not a shape.
  return build(
    transformed,
    transformed === null ? [] : Array.ensure(transformed),
    {
      ...definedMember("included", options?.included),
      ...definedMember("checkLinkage", options?.checkLinkage),
      ...definedMember("meta", options?.meta),
      ...definedMember("jsonapi", options?.jsonapi),
      ...someMember("links", linkageLinks(options)),
    },
    options?.onResource,
    true,
  );
}

// ---------------------------------------------------------------------------
// Pagination links
// ---------------------------------------------------------------------------

/**
 * Options of the pagination link builders.
 *
 * @since 0.13.0
 * @category models
 */
export interface PaginationLinksOptions {
  /**
   * The request's canonical query pairs — `Query.canonicalPairs(listQuery)(query)`
   * — so every link carries the client's `include` / `fields` / `filter` /
   * `sort` alongside its page cursor. The pairs are already in canonical
   * order; each link's `page[*]` pairs take the place of any the list
   * carries.
   */
  readonly query?: ReadonlyArray<Pair>;
}

// A link to one page: the cursor's `page[*]` pairs, slotted into the
// request's other canonical pairs when given, serialised canonically.
const withPage = (
  path: string,
  page: Record<string, number>,
  query?: ReadonlyArray<Pair>,
): string => {
  const cursor: ReadonlyArray<Pair> = Record.toEntries(page).map(([key, value]) => [
    `page[${key}]`,
    String(value),
  ]);
  return withQuery(path, serialise(query === undefined ? cursor : withPagePairs(query, cursor)));
};

// The links of an unpageable collection (a non-positive page size, which
// `page[limit]=0` can request): `self` keeps the request's canonical pairs as
// sent, its own `page[*]` included; nothing else can be linked.
const unpageable = (path: string, query?: ReadonlyArray<Pair>): LinksValue => ({
  self: query === undefined ? path : withQuery(path, serialise(query)),
  first: null,
  prev: null,
  next: null,
  last: null,
});

/**
 * Builds the spec's pagination links (`self` / `first` / `prev` / `next` /
 * `last`) for offset/limit pagination.
 *
 * Links are serialised canonically (`Query.serialise`). Pass the request's
 * canonical pairs as `query` and every link carries them, each page cursor
 * slotted into the `page[*]` position (replacing the request's own), so
 * `next` / `prev` / `first` / `last` are the same query on another page and
 * `self` carries the **effective page window**: the request's canonical
 * string with the page defaults the server applied filled in. A request
 * without page keys (`?sort=-title`) canonicalises to `sort=-title`, while
 * its `self` is `sort=-title&page[offset]=0&page[limit]=<total>` — the
 * window the document actually covers. When the window is unpageable
 * (`limit <= 0`) `self` is the request's pairs as sent and the other links
 * are `null`.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Handlers, Query, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * Handlers.offsetPaginationLinks("/articles", { offset: 0, limit: 10 }, 35)
 * // → { self: "/articles?page[offset]=0&page[limit]=10",
 * //     first: "/articles?page[offset]=0&page[limit]=10",
 * //     prev: null,
 * //     next: "/articles?page[offset]=10&page[limit]=10",
 * //     last: "/articles?page[offset]=30&page[limit]=10" }
 *
 * // …carrying the request's full query
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String }
 * })
 * const listQuery = Query.schema(Article, { fields: true, sort: true, page: Query.Page.Offset })
 * const query: typeof listQuery.Type = {
 *   fields: { articles: ["title"] },
 *   sort: [{ field: "title", direction: "desc" }],
 *   page: { offset: 10, limit: 10 }
 * }
 *
 * Handlers.offsetPaginationLinks("/articles", query.page ?? {}, 35, {
 *   query: Query.canonicalPairs(listQuery)(query)
 * })
 * // → { self: "/articles?fields[articles]=title&sort=-title&page[offset]=10&page[limit]=10",
 * //     first: "/articles?fields[articles]=title&sort=-title&page[offset]=0&page[limit]=10",
 * //     prev: "/articles?fields[articles]=title&sort=-title&page[offset]=0&page[limit]=10",
 * //     next: "/articles?fields[articles]=title&sort=-title&page[offset]=20&page[limit]=10",
 * //     last: "/articles?fields[articles]=title&sort=-title&page[offset]=30&page[limit]=10" }
 * ```
 *
 * @see {@link https://jsonapi.org/format/1.1/#fetching-pagination}
 * @since 0.1.0
 * @category constructors
 */
export const offsetPaginationLinks = (
  path: string,
  page: { readonly offset?: number; readonly limit?: number },
  total: number,
  options?: PaginationLinksOptions,
): LinksValue => {
  const limit = page.limit ?? total;
  const offset = page.offset ?? 0;
  const query = options?.query;
  if (limit <= 0) return unpageable(path, query);
  const lastOffset = Math.floor(Math.max(total - 1, 0) / limit) * limit;
  return {
    self: withPage(path, { offset, limit }, query),
    first: withPage(path, { offset: 0, limit }, query),
    prev: offset > 0 ? withPage(path, { offset: Math.max(offset - limit, 0), limit }, query) : null,
    next: offset + limit < total ? withPage(path, { offset: offset + limit, limit }, query) : null,
    last: withPage(path, { offset: lastOffset, limit }, query),
  };
};

/**
 * Builds the spec's pagination links for page-number/size pagination.
 *
 * Links are serialised canonically (`Query.serialise`); pass the request's
 * canonical pairs as `query` and every link carries them, `self` with the
 * effective page window — see {@link offsetPaginationLinks}.
 *
 * @example
 * ```ts
 * import { Handlers } from "@thomasfosterau/effect-jsonapi"
 *
 * Handlers.numberPaginationLinks("/articles", { number: 2, size: 10 }, 35)
 * // → { self: "/articles?page[number]=2&page[size]=10",
 * //     first: "/articles?page[number]=1&page[size]=10",
 * //     prev: "/articles?page[number]=1&page[size]=10",
 * //     next: "/articles?page[number]=3&page[size]=10",
 * //     last: "/articles?page[number]=4&page[size]=10" }
 *
 * // …carrying the request's other canonical pairs
 * Handlers.numberPaginationLinks("/articles", { number: 2, size: 10 }, 35, { query: [["sort", "-title"]] })
 * // → { self: "/articles?sort=-title&page[number]=2&page[size]=10", … }
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const numberPaginationLinks = (
  path: string,
  page: { readonly number?: number; readonly size?: number },
  total: number,
  options?: PaginationLinksOptions,
): LinksValue => {
  const size = page.size ?? total;
  const number = page.number ?? 1;
  const query = options?.query;
  if (size <= 0) return unpageable(path, query);
  const lastPage = Math.max(Math.ceil(total / size), 1);
  return {
    self: withPage(path, { number, size }, query),
    first: withPage(path, { number: 1, size }, query),
    prev: number > 1 ? withPage(path, { number: number - 1, size }, query) : null,
    next: number < lastPage ? withPage(path, { number: number + 1, size }, query) : null,
    last: withPage(path, { number: lastPage, size }, query),
  };
};
