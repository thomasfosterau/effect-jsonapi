/**
 * The resources a read endpoint's `include` option brings into reach, at the
 * type level and at runtime alike: the legal include paths, the resources
 * those paths reach, and from them the types the endpoint's `included` union
 * admits (`Endpoint`'s default document) and the types `fields: true`
 * declares a sparse fieldset for (`Query.FieldsetResources`).
 *
 * Both consumers derive from this one walk, so the resources a document can
 * carry and the fieldsets a client can request for them cannot drift apart.
 *
 * @internal
 */
// The barrel, not `effect/Array` and friends: `Include` reaches this module,
// and the schema-only entry point resolves `effect` alone
// (`test/entry-points.test.ts`). For the same reason nothing here imports
// `Query`, which is HTTP-tier.
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import type {
  Any,
  IncludableTargets,
  IncludeDepth,
  IncludePath,
  IncludePathsTo,
  ResolveIncludePath,
} from "../Resource.js";
import { directTargets, includePaths, isFamily, memberNames } from "../Resource.js";

// Each resource once, by identity, first occurrence first.
const dedupe = <A>(values: ReadonlyArray<A>): ReadonlyArray<A> =>
  Array.dedupeWith(values, (left, right) => left === right);

/**
 * The `include` paths an `include` option legalises — what
 * `Query.IncludePathsOf` publishes: a declared `Include.Surface`'s paths or an
 * explicit allow-list (both read off the option's `paths`), else the graph
 * derived to the requested depth, else the depth-2 default.
 */
export type LegalIncludePaths<Res extends Any, I> = Extract<
  I extends { readonly paths: ReadonlyArray<infer P> }
    ? P
    : I extends { readonly depth: infer D }
      ? D extends IncludeDepth
        ? IncludePathsTo<Res, D>
        : IncludePath<Res>
      : IncludePath<Res>,
  string
>;

/**
 * Whether an `include` option turns the parameter on: `true`, or an object
 * (`Query.IncludeOptions` or a declared `Include.Surface`). Everything else
 * (`false`, absent, a widened `boolean`) leaves it off.
 */
export type IncludeEnabled<I> = [I] extends [true] ? true : [I] extends [object] ? true : false;

/**
 * Whether an `include` option is a declared `Include.Surface`, whose own
 * `included` union replaces the relationship graph's default.
 */
export type DeclaresSurface<I> = [I] extends [
  { readonly "~@thomasfosterau/effect-jsonapi/include": "surface" },
]
  ? true
  : false;

// The direct targets a response may carry beside the include paths' walk:
// each member's non-`paginated` relationship targets, the default `included`
// union (`Resource.DefaultIncluded`), which a server MAY include by default —
// none under a declared surface, whose own `included` union replaces that
// default. A `paginated` relationship's target never appears in `included`.
type DefaultTargets<Res extends Any, I> =
  DeclaresSurface<I> extends true
    ? never
    : Res extends Any
      ? IncludableTargets<Res["relationships"]>
      : never;

// The resource definitions each of `Res`'s members reaches along `Paths`. The
// paths are the whole endpoint's, so on a heterogeneous endpoint each member
// walks every path, and one it has no includable relationship for reaches
// nothing — `Resource.ResolveIncludePath`, which never crosses a `paginated`
// relationship.
type ReachedBy<Res extends Any, Paths> = ResolveIncludePath<Res, Paths>;

/**
 * The resource definitions a response of an endpoint over `Res` with the
 * `include` option `I` can carry in `included`: the non-`paginated` direct
 * targets (unless `I` is a declared `Include.Surface`) and, when `I` turns
 * `include` on, every resource a legal include path reaches — the leaf of each
 * path and every resource on the way to it. The walk is bounded as the paths
 * are: two hops under `include: true`, the `depth` a `Query.IncludeOptions`
 * names, or the exact `paths` of an allow-list or a surface.
 *
 * Distributes over unions of resource definitions.
 */
export type IncludedResources<Res extends Any, I> =
  | DefaultTargets<Res, I>
  | (IncludeEnabled<I> extends true ? ReachedBy<Res, LegalIncludePaths<Res, I>> : never);

/**
 * `Res` with every `Resource.family` in it replaced by its members, and a
 * member that is itself a family by that family's members in turn. A
 * family's `type` is its name, never a wire type: the resource objects a
 * response carries for it are its members', so a sparse fieldset names a
 * member type, and the family itself names none. A plain resource
 * definition stays as it is, including one whose `type` is a family's name
 * (the base of a base-anchored family, reached in its own right).
 *
 * Distributes over unions of resource definitions.
 */
export type ExpandFamilies<Res> = Res extends {
  readonly members: ReadonlyArray<infer M extends Any>;
}
  ? ExpandFamilies<M>
  : Res;

/**
 * The runtime {@link ExpandFamilies}: each resource, a family replaced by its
 * members (recursively, for a family among them), each once.
 */
export const expandFamilies = (resources: ReadonlyArray<Any>): ReadonlyArray<Any> =>
  dedupe(
    resources.flatMap((resource) =>
      isFamily(resource) ? expandFamilies(resource.members) : [resource],
    ),
  );

/**
 * The include paths an `include` option legalises, at runtime. A declared
 * `Include.Surface` and an explicit `paths` allow-list are the same shape here
 * — both carry the whole dotted paths to legalise — so both take the first
 * branch and neither is ever widened back to a graph walk.
 */
export const includePathsFor = (
  resources: ReadonlyArray<Any>,
  options?: { readonly paths?: ReadonlyArray<string>; readonly depth?: number },
): ReadonlyArray<string> =>
  options?.paths !== undefined
    ? dedupe(options.paths)
    : dedupe(resources.flatMap((resource) => includePaths(resource, options?.depth ?? 2)));

// The resource definitions `resource` reaches along an include path's
// segments: every resource on the way down, its leaf included, stopping at the
// first segment that names none of the current resource's relationships or
// names a `paginated` one. The runtime mirror of `ReachedBy`.
const reachedBy = (resource: Any, segments: ReadonlyArray<string>): ReadonlyArray<Any> =>
  Array.matchLeft(segments, {
    onEmpty: (): ReadonlyArray<Any> => [],
    onNonEmpty: (segment, rest) =>
      Option.match(Record.get(resource.relationships, segment), {
        onNone: (): ReadonlyArray<Any> => [],
        onSome: (descriptor) => {
          if (!descriptor.includable) return [];
          const target = descriptor.ref();
          return [target, ...reachedBy(target, rest)];
        },
      }),
  });

/**
 * The runtime mirror of {@link IncludedResources}: the resources'
 * non-`paginated` direct targets unless `include` is a declared `surface`,
 * then every resource the endpoint's legal include `paths` reach (none while
 * `include` is off), in that order and without repeats.
 */
export const includedResources = (
  resources: ReadonlyArray<Any>,
  surface: boolean,
  paths: ReadonlyArray<string>,
): ReadonlyArray<Any> =>
  dedupe([
    ...(surface ? [] : resources.flatMap(directTargets)),
    ...paths.flatMap((path) =>
      resources.flatMap((resource) => reachedBy(resource, path.split("."))),
    ),
  ]);

// One segment of a dotted path renamed through `names` (each resource's
// renamed members, key to wire or wire to key) on the first of `current` that
// renames it, with the resources the next segment is read on: the target of
// the relationship it names (by `key`, its key spelling), or none.
const renamedSegment = (
  current: ReadonlyArray<Any>,
  segment: string,
  names: (resource: Any) => Record.ReadonlyRecord<string, string>,
  key: (segment: string, renamed: string) => string,
): readonly [ReadonlyArray<Any>, string] => {
  const renamed = Option.getOrElse(
    Array.findFirst(current, (resource) => Record.get(names(resource), segment)),
    () => segment,
  );
  const relationship = key(segment, renamed);
  const next = Option.match(
    Array.findFirst(current, (resource) => Record.get(resource.relationships, relationship)),
    {
      onNone: (): ReadonlyArray<Any> => [],
      onSome: (descriptor) =>
        descriptor.kind === "paginated" ? [] : expandFamilies([descriptor.ref()]),
    },
  );
  return [next, renamed];
};

const inverse = (
  names: Record.ReadonlyRecord<string, string>,
): Record.ReadonlyRecord<string, string> =>
  Record.fromEntries(Record.toEntries(names).map(([key, wire]) => [wire, key] as const));

/**
 * A dotted path (an include path, or a filter or sort path such as
 * `author.createdAt`) spelled in wire names: each segment the name the
 * resource declaring it gives that member (`Resource.make`'s `memberNames`),
 * the path walked from `resources` through its relationships (a family's
 * members standing for it). A segment no resource on the way renames keeps
 * its spelling.
 */
export const wirePath = (resources: ReadonlyArray<Any>, path: string): string =>
  Array.mapAccum(path.split("."), expandFamilies(resources), (current, segment) =>
    renamedSegment(current, segment, memberNames, (keySegment) => keySegment),
  )[1].join(".");

/** {@link wirePath} read backwards: a wire path spelled in keys. */
export const keyPath = (resources: ReadonlyArray<Any>, path: string): string =>
  Array.mapAccum(path.split("."), expandFamilies(resources), (current, segment) =>
    renamedSegment(
      current,
      segment,
      (resource) => inverse(memberNames(resource)),
      (_, keySegment) => keySegment,
    ),
  )[1].join(".");
