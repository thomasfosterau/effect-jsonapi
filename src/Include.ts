/**
 * Declaring a resource's `?include=` surface **once**.
 *
 * Serving compound documents correctly needs three things to agree:
 *
 *   1. a whitelist of the dotted paths the endpoint accepts, so an unserved
 *      path is rejected (400) rather than silently answered with an empty
 *      `included`;
 *   2. the `included` member's union in the success schema — `HttpApiBuilder`
 *      strips a resolved `included` whose schema doesn't declare the union, so
 *      getting this wrong means the walk runs and the client receives nothing;
 *   3. the advertised `include` query parameter, present only on endpoints
 *      that actually serve a walk.
 *
 * A {@link Surface} is one nested declaration all three project from, so they
 * cannot drift:
 *
 * ```ts skip-type-checking
 * const surface = Include.make(Article, {
 *   author: Person,
 *   comments: Include.nested(Comment, { author: Person })
 * })
 *
 * surface.paths    // ["author", "comments", "comments.author"] — the whitelist
 * surface.included // Schema.Union([Person, Comment])           — the `included` union
 *
 * Endpoint.get(Article, { include: surface })                   // the advertised parameter
 * ```
 *
 * Three properties are load-bearing:
 *
 *   - **The whitelist spells depth.** `comments` and `comments.author` are
 *     separate entries, so `comments.editor` is rejected even though
 *     `comments` is includable. Matching only a path's head segment — which a
 *     flat whitelist forces — would admit any deep path on the strength of its
 *     first hop. {@link Query.Include} validates against the whole dotted
 *     path.
 *   - **Nesting only ever *adds* paths.** Wrapping a key in {@link nested}
 *     keeps `?include=<key>` meaning exactly what it did.
 *   - **The union carries every depth.** A walk that hoists a Comment *and*
 *     the Person behind it needs both arms, or the deeper one is stripped on
 *     encode. Deriving the union from the same declaration is what stops the
 *     hand-widened "the document's union is wider than the surface's own"
 *     divergence.
 *
 * ## Depth
 *
 * The derivation recurses over the **declaration you wrote**, not over the
 * resource graph, so it terminates by construction: a spec is a finite object
 * literal and cannot be made cyclic (a `const` cannot reference itself in its
 * own initialiser). That is what lifts the graph-derived
 * {@link Resource.IncludePath}'s hard depth-2 ceiling — depth becomes a
 * property of what you wrote rather than of TypeScript's inference budget.
 *
 * The recursion is nonetheless capped, explicitly, at {@link MAX_DEPTH} hops,
 * so a pathological declaration degrades predictably instead of exhausting
 * TypeScript's instantiation budget. The cap is enforced on **both** sides and
 * the two agree: the type-level derivation truncates past it, and
 * {@link make} / {@link paths} throw on a path that exceeds it — so an
 * over-deep surface fails loudly at module initialisation rather than quietly
 * advertising fewer paths than it declares.
 *
 * @since 0.15.0
 */
import * as MutableHashSet from "effect/MutableHashSet";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Array from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { IncludedResources } from "./internal/includeGraph.js";
import { includedResources, includePathsFor } from "./internal/includeGraph.js";
import type { Any, IncludableKeys, IncludeDepth, IncludePathsTo, Target } from "./Resource.js";
import { declarationError } from "./internal/errors.js";

// The discriminant key both a branch and a surface carry, so neither can be
// confused with a resource definition (or with `Query.IncludeOptions`, whose
// keys are `paths` / `depth`).
const TAG = "~@thomasfosterau/effect-jsonapi/include";

// ---------------------------------------------------------------------------
// Depth
// ---------------------------------------------------------------------------

/**
 * The maximum number of hops a declared include surface may take — the
 * explicit bound on the derivation's recursion.
 *
 * Six hops is far beyond any path a real JSON:API client asks for
 * (`?include=a.b.c.d.e.f`), and bounding it keeps a pathological declaration
 * from exhausting TypeScript's instantiation budget with an unhelpful
 * "type instantiation is excessively deep" error.
 *
 * The bound is enforced identically at both levels: {@link Paths} and
 * {@link Members} truncate past it, and {@link make} / {@link paths} /
 * {@link included} throw on a path that exceeds it, so the whitelist a surface
 * advertises is always exactly the one its type describes.
 *
 * @example
 * ```ts
 * import { Include } from "@thomasfosterau/effect-jsonapi"
 *
 * Include.MAX_DEPTH // 6
 * ```
 *
 * @since 0.15.0
 * @category constants
 */
export const MAX_DEPTH = 6;

/**
 * The type-level counterpart of {@link MAX_DEPTH}.
 *
 * @since 0.15.0
 * @category type-level
 */
export type MaxDepth = typeof MAX_DEPTH;

// The recursion budget, as a tuple whose *length* is `MAX_DEPTH`. A tuple
// counter is used rather than arithmetic on a numeric literal because it costs
// one instantiation per level and can never diverge.
type Budget = readonly [unknown, unknown, unknown, unknown, unknown, unknown];

// One hop's worth of budget spent.
type Spend<D extends ReadonlyArray<unknown>> = D extends readonly [unknown, ...infer Rest]
  ? Rest
  : readonly [];

// ---------------------------------------------------------------------------
// The declaration
// ---------------------------------------------------------------------------

/**
 * A relationship key whose target can itself be walked further — what
 * {@link nested} builds.
 *
 * The erased form, for accepting "any branch". {@link Branch} is the precise
 * one.
 *
 * @since 0.15.0
 * @category models
 */
export interface AnyBranch {
  readonly "~@thomasfosterau/effect-jsonapi/include": "branch";
  /** The resource this key points at. */
  readonly target: Any;
  /** The surface reachable *through* it. */
  readonly children: AnySpec;
}

/**
 * An include-surface declaration, erased: a record of relationship keys, each
 * naming either the resource it points at (a leaf) or a {@link Branch} (a hop
 * that can be walked further).
 *
 * {@link Spec} is the form checked against a resource's relationship graph.
 *
 * @since 0.15.0
 * @category models
 */
export interface AnySpec {
  readonly [key: string]: Any | AnyBranch;
}

/**
 * A walkable branch: the resource a relationship key points at, plus the
 * surface reachable through it.
 *
 * @since 0.15.0
 * @category models
 */
export interface Branch<Res extends Any, S extends AnySpec> extends AnyBranch {
  readonly target: Res;
  readonly children: S;
}

/**
 * An include-surface declaration for a resource: a subset of its
 * **includable** relationship keys (every key except `paginated` ones, whose
 * data is never inlined), each naming the resource that key targets — or a
 * {@link nested} branch over it.
 *
 * The constraint reaches exactly one hop: a branch's own children are checked
 * against *its* target by {@link nested}'s signature, at the call site that
 * writes them. Checking the whole nesting in one constraint would have to
 * recurse through the resource graph, which is unbounded whenever the graph
 * has a cycle — the recursion here is over the finite declaration instead.
 *
 * @since 0.15.0
 * @category models
 */
export type Spec<Res extends Any> = {
  readonly [K in IncludableKeys<Res>]?: Target<Res, K> | Branch<Target<Res, K>, AnySpec>;
};

// Resolves to `T` for every concrete declaration; needed because `Spec<Res>`
// can't be proven to satisfy `AnySpec` while `Res` is still generic. The same
// device as `Resource`'s `AsFields`.
type AsSpec<T> = T extends AnySpec ? T : never;

/**
 * Declares that a relationship key's target can itself be walked: the key
 * keeps meaning what it did, and every path of `children` is *added* below it.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Include, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Company = Resource.make("companies", {
 *   attributes: { name: Schema.NonEmptyString }
 * })
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString },
 *   relationships: { company: Relationship.one(() => Company) }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * // `author` still means `?include=author`; `author.company` is added below it
 * const surface = Include.make(Article, {
 *   author: Include.nested(Person, { company: Company })
 * })
 *
 * surface.paths // ["author", "author.company"]
 * ```
 *
 * @since 0.15.0
 * @category constructors
 */
export function nested<Res extends Any, const S extends Spec<Res>>(
  target: Res,
  children: S,
): Branch<Res, AsSpec<S>>;
// Erased: the branch carries `target` and `children` as given, which the
// overload names.
export function nested(target: Any, children: AnySpec): AnyBranch {
  // Annotated, so that `TAG` drifting from the discriminant the interfaces
  // declare would be a compile error here.
  const branch: AnyBranch = { [TAG]: "branch", target, children };
  return branch;
}

/**
 * Whether a value is a {@link nested} branch rather than a resource
 * definition.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Include, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString }
 * })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * Include.isBranch(Include.nested(Comment, { author: Person })) // true
 * Include.isBranch(Person) // false
 * ```
 *
 * @since 0.15.0
 * @category guards
 */
export const isBranch = (input: unknown): input is AnyBranch =>
  Predicate.hasProperty(input, TAG) && input[TAG] === "branch";

// ---------------------------------------------------------------------------
// The derivations
// ---------------------------------------------------------------------------

// The dotted-path derivation, one hop per level of remaining budget. A leaf
// contributes its key; a branch contributes its key *and* every path below it,
// so nesting only ever adds paths. Past the budget the recursion yields
// `never`, and `${K}.${never}` collapses to `never` — the deeper paths drop
// out while the shallower ones stand.
type PathsAt<S, D extends ReadonlyArray<unknown>> = D extends readonly []
  ? never
  : {
      [K in keyof S & string]: S[K] extends { readonly children: infer C }
        ? K | `${K}.${PathsAt<C, Spend<D>>}`
        : K;
    }[keyof S & string];

/**
 * The dotted `?include=` paths a declaration legalises, as a union of string
 * literals — **every** depth, in the spec's §7.1 grammar.
 *
 * `comments` and `comments.author` are separate members, so a whitelist built
 * from this rejects `comments.editor` even though `comments` is includable.
 *
 * Recursion is over the declaration, bounded by {@link MAX_DEPTH}.
 *
 * @since 0.15.0
 * @category type-level
 */
export type Paths<S extends AnySpec> = PathsAt<S, Budget>;

// The target derivation, structurally identical to `PathsAt` — same walk, same
// budget, so the union can never describe a different set of hops than the
// whitelist does.
type MembersAt<S, D extends ReadonlyArray<unknown>> = D extends readonly []
  ? never
  : {
      [K in keyof S]: S[K] extends { readonly target: infer T; readonly children: infer C }
        ? T | MembersAt<C, Spend<D>>
        : S[K];
    }[keyof S];

/**
 * The resource definitions a declaration brings into a compound document —
 * every depth, not just the leaves: a walk that hoists a Comment and the
 * Person behind it contributes both.
 *
 * A union deduplicates identical members on its own; {@link included} does the
 * same at runtime by schema **identity**, so two keys pointing at the same
 * resource contribute one member while two distinct resources that happen to
 * share a shape stay distinct.
 *
 * @since 0.15.0
 * @category type-level
 */
export type Members<S extends AnySpec> = Extract<MembersAt<S, Budget>, Any>;

/**
 * The `included` union a declaration derives: a `Schema.Union` over its
 * {@link Members}, flat and deduplicated.
 *
 * This is what a success document's `included` member must be declared as —
 * `HttpApiBuilder` strips resources the union doesn't admit.
 *
 * @since 0.15.0
 * @category models
 */
export interface Included<S extends AnySpec> extends Schema.Union<ReadonlyArray<Members<S>>> {}

// ---------------------------------------------------------------------------
// The surface
// ---------------------------------------------------------------------------

/**
 * A declared include surface, erased — the form the endpoint constructors and
 * {@link Query.Include} accept. {@link Surface} is the precise one.
 *
 * @since 0.15.0
 * @category models
 */
export interface AnySurface {
  readonly "~@thomasfosterau/effect-jsonapi/include": "surface";
  readonly resource: Any;
  readonly paths: ReadonlyArray<string>;
  readonly included: Schema.Top;
  readonly targets: HashMap.HashMap<string, Any>;
  has(path: string): boolean;
}

/**
 * One resource's declared `?include=` surface: the single declaration the
 * whitelist, the `included` union and the advertised parameter all project
 * from.
 *
 * Built by {@link make}. Pass it as an endpoint's `include` option and all
 * three follow from it at once.
 *
 * @since 0.15.0
 * @category models
 */
export interface Surface<Res extends Any, S extends AnySpec> {
  readonly "~@thomasfosterau/effect-jsonapi/include": "surface";
  /** The resource whose surface this is. */
  readonly resource: Res;
  /** The declaration itself. */
  readonly spec: S;
  /**
   * The accepted dotted paths, every depth, in walk order (a parent always
   * precedes the paths below it). The whitelist {@link Query.Include}
   * validates against — as whole paths, never head segments.
   */
  readonly paths: ReadonlyArray<Paths<S>>;
  /** The `included` member's union: every resource the walk can hoist. */
  readonly included: Included<S>;
  /**
   * Each accepted path mapped to the resource definition it resolves to.
   * Because nesting only ever adds paths, every prefix of an accepted path is
   * itself an accepted path, so a resolver stepping one level at a time can
   * look up the target type of each hop it is about to load.
   */
  readonly targets: HashMap.HashMap<string, Members<S>>;
  /**
   * Whether a path is on the whitelist — the whole dotted path, not its head
   * segment.
   */
  has(path: string): path is Paths<S>;
}

/**
 * A declared surface over a particular resource, whatever it declares — the
 * constraint an `include` option uses to accept "this resource's surface".
 *
 * @since 0.15.0
 * @category models
 */
export type SurfaceFor<Res extends Any> = AnySurface & { readonly resource: Res };

/**
 * Whether a value is a declared include {@link Surface} — as opposed to a
 * boolean, or a `Query.IncludeOptions` object.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Include, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * Include.isSurface(Include.make(Article, { author: Person })) // true
 * Include.isSurface({ paths: ["author"] }) // false
 * ```
 *
 * @since 0.15.0
 * @category guards
 */
export const isSurface = (input: unknown): input is AnySurface =>
  Predicate.hasProperty(input, TAG) && input[TAG] === "surface";

// ---------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------

interface Entry {
  readonly path: string;
  readonly target: Any;
}

// Checks one hop against the resource graph, so a surface cannot advertise a
// path the resource doesn't have. `owner` is absent for the standalone
// projections, which take a declaration without a resource to check it against.
const checkHop = (owner: Any, key: string, target: Any, path: string): void => {
  const descriptor = owner.relationships[key];
  if (descriptor === undefined) {
    throw declarationError(
      `Include: "${path}" — resource "${owner.type}" declares no relationship "${key}"`,
    );
  }
  if (!descriptor.includable) {
    throw declarationError(
      `Include: "${path}" — relationship "${key}" on "${owner.type}" is not includable; ` +
        "a paginated relationship, or one declared `includable: false`, is never included",
    );
  }
  const declared = descriptor.ref();
  if (declared.type !== target.type) {
    throw declarationError(
      `Include: "${path}" — relationship "${key}" on "${owner.type}" targets "${declared.type}", ` +
        `but the surface declares "${target.type}"`,
    );
  }
};

// The one walk every projection reads: depth-first, a parent emitted before
// everything below it, so `paths` order is walk order and a prefix always
// precedes the paths it prefixes.
const walk = (
  owner: Option.Option<Any>,
  spec: AnySpec,
  prefix: string,
  depth: number,
  out: Array<Entry>,
): void => {
  Array.forEach(Record.toEntries(spec), ([key, value]) => {
    // `Spec` marks every key optional, so an explicitly-undefined key is
    // representable; it declares nothing.
    if (value === undefined) return;
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (depth > MAX_DEPTH) {
      throw declarationError(
        `Include: "${path}" is ${depth} hops deep, past the ${MAX_DEPTH}-hop maximum (Include.MAX_DEPTH)`,
      );
    }
    const branch = isBranch(value);
    const target = branch ? value.target : value;
    if (Option.isSome(owner)) checkHop(owner.value, key, target, path);
    out.push({ path, target });
    if (branch) walk(Option.some(target), value.children, path, depth + 1, out);
  });
};

const entriesOf = (owner: Option.Option<Any>, spec: AnySpec): ReadonlyArray<Entry> => {
  const out: Array<Entry> = [];
  walk(owner, spec, "", 1, out);
  return out;
};

// ---------------------------------------------------------------------------
// The projections
// ---------------------------------------------------------------------------

/**
 * The dotted-path whitelist a declaration legalises: every path at every
 * depth, in the spec's §7.1 grammar, in walk order.
 *
 * This is the standalone projection; a {@link Surface} carries the same value
 * as its `paths`.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Include, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString }
 * })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * Include.paths({ author: Person, comments: Include.nested(Comment, { author: Person }) })
 * // → ["author", "comments", "comments.author"]
 * ```
 *
 * @since 0.15.0
 * @category accessors
 */
export function paths<const S extends AnySpec>(spec: S): ReadonlyArray<Paths<S>>;
export function paths(spec: AnySpec): ReadonlyArray<string> {
  const seen = MutableHashSet.empty<string>();
  const out: Array<string> = [];
  Array.forEach(entriesOf(Option.none(), spec), (entry) => {
    if (MutableHashSet.has(seen, entry.path)) return;
    MutableHashSet.add(seen, entry.path);
    out.push(entry.path);
  });
  return out;
}

/**
 * The `included` union of a read endpoint's default document, for an endpoint
 * over `Res` with the `include` option `I`: a `Schema.Union` over the
 * non-`paginated` direct targets (unless `I` is a declared {@link Surface})
 * and, when `I` turns `include` on, every resource a legal include path
 * reaches. For a declared surface that is exactly the resources the
 * surface declares, its own {@link Included} union.
 *
 * Distributes over a widened `include`, as `Endpoint.get` / `list` /
 * `related` do: under `include: boolean` it admits what either value admits,
 * since the endpoint built from that value may have turned `include` on.
 *
 * What {@link included} returns for a resource and an endpoint `include`
 * option. {@link MembersReachable} is the members form's.
 *
 * @since 0.17.0
 * @category models
 */
export interface Reachable<Res extends Any, I> extends Schema.Union<
  ReadonlyArray<I extends unknown ? IncludedResources<Res, I> : never>
> {}

/**
 * The `included` union of a heterogeneous endpoint (`Endpoint.collection` /
 * `polymorphic`) over `Members` with the `include` option `I`, as
 * {@link Reachable} is for one resource: the members' non-`paginated` direct
 * targets and, when `I` turns `include` on, every resource a legal include
 * path reaches from any member.
 *
 * Like {@link Reachable} it distributes over a widened `include`, as
 * `collection` and `polymorphic` do: under `include: boolean` it admits
 * what either value admits, since the endpoint built from that value may have
 * turned `include` on.
 *
 * A declared {@link Surface} gives the surface's own `included` (see
 * {@link included}), which `collection` and `polymorphic` bind.
 *
 * @since 0.17.0
 * @category models
 */
export interface MembersReachable<Members extends Any, I> extends Schema.Union<
  ReadonlyArray<I extends unknown ? IncludedResources<Members, I> : never>
> {}

// The members form's result. Each declared surface in `I` gives its own
// `included`; the rest of `I` (a boolean or a `Query.IncludeOptions`) gives
// `MembersReachable` over it, distributed as `collection` / `polymorphic`
// type theirs. So `which ? surface : true` is typed as either union,
// as the runtime returns one or the other.
type MembersIncluded<Members extends Any, I> =
  | (I extends { readonly included: infer Declared } ? Declared : never)
  | ([Exclude<I, { readonly included: unknown }>] extends [never]
      ? never
      : MembersReachable<Members, Exclude<I, { readonly included: unknown }>>);

// A `Query.IncludeOptions` over `Res`, and an endpoint's `include` option over
// `Res` (`Query.IncludeOption`), spelled out here because `Query` is HTTP-tier
// and this module belongs to the schema-only entry point
// (`test/entry-points.test.ts`). `test/include-depth-included.types.ts` pins that
// every `Query.IncludeOption` is accepted.
interface GraphOptions<Res extends Any> {
  readonly paths?: ReadonlyArray<IncludePathsTo<Res, 3>>;
  readonly depth?: IncludeDepth;
  readonly "~@thomasfosterau/effect-jsonapi/include"?: never;
}
type EndpointInclude<Res extends Any> = boolean | GraphOptions<Res> | SurfaceFor<Res>;

// What an endpoint's `include` option is at runtime: a boolean, a
// `Query.IncludeOptions`, or a declared surface.
type IncludeInput =
  | boolean
  | AnySurface
  | { readonly paths?: ReadonlyArray<string>; readonly depth?: number };

// The `included` union an endpoint over `resources` with the `include` option
// `include` binds by default — the runtime `Reachable`, built as `Endpoint`'s
// default documents build theirs: a surface's own union, else the direct
// targets and every resource the legal paths reach (none while `include` is
// off). A surface is told from a `Query.IncludeOptions` by its tag, which the
// options type never carries. The tag check mirrors `isSurface`, inlined so
// `include` narrows within `IncludeInput` instead of widening from `unknown`.
const endpointIncluded = (resources: ReadonlyArray<Any>, include: IncludeInput): Schema.Top => {
  if (include === false) return Schema.Union(includedResources(resources, false, []));
  if (include === true) {
    return Schema.Union(includedResources(resources, false, includePathsFor(resources)));
  }
  if (TAG in include && include[TAG] === "surface") return include.included;
  return Schema.Union(includedResources(resources, false, includePathsFor(resources, include)));
};

// Whether `included`'s first argument is the members of a heterogeneous
// endpoint, rather than one resource or a declaration.
const isMembers = (source: AnySpec | Any | ReadonlyArray<Any>): source is ReadonlyArray<Any> =>
  globalThis.Array.isArray(source);

/**
 * The `included` union a declaration derives, or the one a read endpoint's
 * default document carries.
 *
 * **From a declaration** — `Include.included(spec)`: one flat `Schema.Union`
 * over every resource the walk can hoist, at every depth. Members are
 * deduplicated by schema **identity**, in walk order — two keys pointing at
 * the same resource contribute one member, and two genuinely distinct
 * resources that happen to share a shape do not collapse. This is the
 * standalone projection; a {@link Surface} carries the same schema as its
 * `included`.
 *
 * **From a resource and an endpoint `include` option** —
 * `Include.included(Article, { include: true })`: the union the default
 * document of `Endpoint.get` / `list` over `Article` with that `include`
 * option admits in `included` — the non-`paginated` direct targets and, when
 * `include` is `true` or a `Query.IncludeOptions`, every resource a legal
 * include path reaches; a declared {@link Surface}'s own `included`. A widened
 * `include: boolean` gives what either value admits, as the endpoints do
 * ({@link Reachable}). Pass a `related` endpoint's *target* for its union; a
 * `Resource.family` passed itself is a `related` endpoint's target too, and
 * gives the union of a `related` endpoint over that family, which walks the
 * family's own graph.
 *
 * **From the members of a heterogeneous endpoint** —
 * `Include.included([Article, Person], { include: true })`: the array of a
 * `collection` endpoint's resources, or `family.members` for a `polymorphic`
 * endpoint over `family`, gives the union of their default documents, over
 * every member's direct targets and paths ({@link MembersReachable}). A
 * widened `include: boolean` gives what either value admits, as those
 * endpoints do. A declared surface gives the surface's own
 * `included`, as `collection` and `polymorphic` bind it, and an `include`
 * that may be a surface or not (`which ? surface : true`) is typed as either
 * union.
 *
 * The resource and members forms give the union of an endpoint that does not
 * declare `fields`. With `fields: true` the default document's `included`
 * members admit any subset of their fields, while this union's members
 * stay strict: it is the union a strict `success` override declares. That is
 * the use it exists for: an endpoint that overrides `success` with a wire
 * variant declares it, so that every path it advertises can still be
 * encoded.
 *
 * The forms are told apart by the first argument: a declaration is a plain
 * record of relationship keys, a resource a schema, and members an array;
 * only the resource and members forms take the `{ include }` options.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Document, Endpoint, Include, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * // From a declaration: `author` and `comments.author` are the same resource,
 * // so one member, not two
 * const declared = Include.included({
 *   author: Person,
 *   comments: Include.nested(Comment, { author: Person })
 * })
 * declared.members.length // 2
 *
 * // From a resource and an endpoint's `include` option: the union
 * // `Endpoint.get(Article, { include: true })` binds by default
 * const reachable = Include.included(Article, { include: true })
 * reachable.members.length // 2 — Person and Comment
 *
 * // From the members of `Endpoint.collection([Article, Person], …)`
 * const search = Include.included([Article, Person], { include: true })
 * search.members.length // 2 — Person and Comment
 *
 * // …which a wire-variant `success` reuses instead of listing the types by hand
 * const WireArticle = Schema.Struct({ ...Article.fields })
 * const get = Endpoint.get(Article, {
 *   include: true,
 *   success: Document.DataDocument(WireArticle, { included: reachable })
 * })
 * ```
 *
 * @since 0.15.0 (the resource and members forms since 0.17.0)
 * @category accessors
 */
export function included<const S extends AnySpec>(spec: S): Included<S>;
// Keep the resource form before the members form; the order is deliberate,
// not untidy. TypeScript 6 (the JS compiler: the language service editors
// load, and `tsc6` here) lists the failing overloads in declaration order, so
// a bad `paths` / `depth` on a resource (likeliest meant for this form) leads
// with this form's error, naming the bad path. The cost falls on TypeScript 7, the
// checker of record (`vp run check`): it reports only the last overload's
// error, so the same bad option reads as the members form's argument error
// on the resource (`Resource<…>` is missing the properties of
// `readonly Any[]`). That is accepted because editors run TypeScript 6. The
// rejections are pinned by "The overloads cannot be confused" in
// test/include-depth-included.types.ts.
export function included<Res extends Any, const I extends EndpointInclude<Res>>(
  resource: Res,
  options: { readonly include: I },
): Reachable<Res, I>;
export function included<
  const Resources extends ReadonlyArray<Any>,
  const I extends EndpointInclude<Resources[number]>,
>(resources: Resources, options: { readonly include: I }): MembersIncluded<Resources[number], I>;
export function included(
  source: AnySpec | Any | ReadonlyArray<Any>,
  options?: { readonly include: IncludeInput },
): Schema.Top {
  if (isMembers(source)) return endpointIncluded(source, options?.include ?? false);
  if (Schema.isSchema(source)) return endpointIncluded([source], options?.include ?? false);
  // By identity: `Arr.dedupe` compares structurally, which would hash whole
  // schema graphs.
  return Schema.Union(
    Array.dedupeWith(
      Array.map(entriesOf(Option.none(), source), (entry) => entry.target),
      Object.is,
    ),
  );
}

// A surface as `make` builds it, before the overload derives its literals.
interface BuiltSurface extends AnySurface {
  readonly spec: AnySpec;
}

/**
 * Declares a resource's `?include=` surface — the one declaration the
 * whitelist, the `included` union and the advertised parameter all project
 * from.
 *
 * Every key must be one of the resource's **includable** relationships (a
 * `paginated` relationship carries no inline linkage, so it is never
 * includable) and must name the resource that relationship actually targets;
 * both are compile errors, and both are re-checked at construction so a
 * surface built from erased values can't advertise a path the graph doesn't
 * have. A declaration deeper than {@link MAX_DEPTH} hops throws here rather
 * than quietly advertising fewer paths than it declares.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Endpoint, Group, Include, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * // One declaration…
 * const surface = Include.make(Article, {
 *   author: Person,
 *   comments: Include.nested(Comment, { author: Person })
 * })
 *
 * surface.paths                 // ["author", "comments", "comments.author"]
 * surface.included.members.length // 2 — Person and Comment
 * surface.has("comments.author")  // true
 * surface.has("comments.editor")  // false — the whole path is matched
 *
 * // …and the endpoints project all three from it
 * const articles = Group.make(
 *   Article,
 *   Endpoint.get(Article, { include: surface }),
 *   Endpoint.list(Article, { include: surface })
 * )
 * ```
 *
 * @since 0.15.0
 * @category constructors
 */
export function make<Res extends Any, const S extends Spec<Res>>(
  resource: Res,
  spec: S,
): Surface<Res, AsSpec<S>>;
// Erased: the surface's `paths` and `targets` are the literals the walk of
// `spec` produced, which the overload derives.
export function make(resource: Any, spec: AnySpec): BuiltSurface {
  const entries = entriesOf(Option.some(resource), spec);
  if (Array.isReadonlyArrayEmpty(entries)) {
    throw declarationError(
      `Include.make: the surface for "${resource.type}" declares no paths; ` +
        "omit the `include` option entirely for an endpoint that serves no walk",
    );
  }

  const seenPath = MutableHashSet.empty<string>();
  const declared: Array<string> = [];
  const targetEntries: Array<readonly [string, Any]> = [];
  Array.forEach(entries, (entry) => {
    if (MutableHashSet.has(seenPath, entry.path)) return;
    MutableHashSet.add(seenPath, entry.path);
    declared.push(entry.path);
    targetEntries.push([entry.path, entry.target]);
  });
  const targets = HashMap.fromIterable(targetEntries);
  // By identity: `Arr.dedupe` compares structurally, which would hash whole
  // schema graphs.
  const members = Array.dedupeWith(
    Array.map(entries, (entry) => entry.target),
    Object.is,
  );

  // Built against the erased shape first, which pins `TAG` to the
  // discriminant the interfaces declare.
  const surface: AnySurface = {
    [TAG]: "surface",
    resource,
    paths: declared,
    included: Schema.Union(members),
    targets,
    has: (path: string) => HashMap.has(targets, path),
  };
  return { ...surface, spec };
}
