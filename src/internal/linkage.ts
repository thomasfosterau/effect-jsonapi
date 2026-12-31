/**
 * The compound-document reachability walk behind the spec's full-linkage
 * rule: an `included` member is linked when it can be reached from the
 * primary data by following resource linkage, through the primary data's
 * relationships and then through other `included` members'. When the primary
 * data is itself resource linkage (a relationship document's identifiers),
 * those identifiers are where the walk starts ({@link seeds}).
 *
 * It works on string keys, not on resource values, so the document builders
 * (typed values) and a checker over arbitrary JSON can walk the same graph
 * with their own notion of identity and linkage. The JSON checker
 * ({@link unlinkedIncluded}) is here too: the conformance kit's
 * `spec/document/full-linkage` rule runs it over a response it fetched, and
 * the endpoint middleware runs it over the document the endpoint encoded,
 * so the two judge the wire the same way.
 *
 * @internal
 */
import * as Record from "effect/Record";
import * as Array from "effect/Array";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import { assign } from "./define.js";
import type * as Handlers from "../Handlers.js";

/**
 * Every key reachable from `seeds`: the seeds themselves, then the keys
 * `linkageOf` yields for each reached key, level by level until a level
 * reaches nothing new. `linkageOf` yields nothing for a key that names no
 * resource in the document (a reference the document does not include), which
 * ends that branch. Cycles terminate: a key is expanded at most once.
 */
export const reachable = (
  seeds: Iterable<string>,
  linkageOf: (key: string) => Iterable<string>,
): MutableHashSet.MutableHashSet<string> => {
  // Mutable, and keyed by plain strings, which `MutableHashSet` holds in a
  // native `Set`: this runs over every compound document a response carries.
  const reached = MutableHashSet.empty<string>();
  let level = Array.fromIterable(seeds);
  // oxlint-disable-next-line effect/imperative-loops -- one pass per level: recursing per level overflows the stack on a long chain of included members
  while (Array.isReadonlyArrayNonEmpty(level)) {
    const fresh = Array.filter(level, (key) => {
      if (MutableHashSet.has(reached, key)) return false;
      MutableHashSet.add(reached, key);
      return true;
    });
    level = Array.flatMap(fresh, (key) => Array.fromIterable(linkageOf(key)));
  }
  return reached;
};

/** @internal */
export const isRecord = (input: unknown): input is Record.ReadonlyRecord<string, unknown> =>
  Predicate.isObject(input);

/**
 * Whether a JSON value is an array.
 *
 * @internal
 */
export const isJsonArray = (json: unknown): json is Schema.JsonArray =>
  globalThis.Array.isArray(json);

/**
 * Whether a JSON value is an object — not an array, `null` or a scalar.
 *
 * @internal
 */
export const isJsonObject = (json: unknown): json is Schema.JsonObject => Predicate.isObject(json);

/**
 * The comparable string `identity` gives a resource with this `type` and `id`.
 *
 * @internal
 */
export const idKey = (type: string, id: string): string => `id:${type.length}:${type}:${id}`;

// `type`'s length prefix keeps the key injective whatever either part holds.
const lidKey = (type: string, lid: string): string => `lid:${type.length}:${type}:${lid}`;

// Appends a resource object's identity key to `out` when it has one. The
// allocation-free form of `identity`, for the per-element linkage walk.
const pushIdentity = (resource: Parameters<typeof identity>[0], out: Array<string>): void => {
  const type = resource["type"];
  if (!Predicate.isString(type)) return;
  const id = resource["id"];
  if (Predicate.isString(id)) out.push(idKey(type, id));
  else {
    const lid = resource["lid"];
    if (Predicate.isString(lid)) out.push(lidKey(type, lid));
  }
};

/**
 * A resource object's `(type, id)` identity as a comparable string, or
 * `None` when it carries no usable identity.
 *
 * @internal
 */
export const identity = (
  resource: Record.ReadonlyRecord<string, unknown>,
): Option.Option<string> => {
  const type = resource["type"];
  if (!Predicate.isString(type)) return Option.none();
  const id = resource["id"];
  if (Predicate.isString(id)) return Option.some(idKey(type, id));
  const lid = resource["lid"];
  return Predicate.isString(lid) ? Option.some(lidKey(type, lid)) : Option.none();
};

// A resource object's identity as zero or one keys.
const identities = (resource: Parameters<typeof identity>[0]): ReadonlyArray<string> => {
  const out: Array<string> = [];
  pushIdentity(resource, out);
  return out;
};

/**
 * Whether a primary-data element is a resource identifier object rather than
 * a resource object: it carries none of the members only a resource object
 * may (`attributes`, `relationships`, `links`).
 *
 * @internal
 */
export const isIdentifierObject = (value: {
  readonly attributes?: unknown;
  readonly relationships?: unknown;
  readonly links?: unknown;
}): boolean => !("attributes" in value) && !("relationships" in value) && !("links" in value);

/**
 * Whether a document's primary data, as its elements, is resource linkage — a
 * relationship document's (§Fetching Relationships): at least one element,
 * every one an identifier object ({@link isIdentifierObject}). Empty or
 * `null` primary data seeds nothing either way, so it is read as resources.
 *
 * A resource object carrying only `type` and `id` (and perhaps `meta`) cannot
 * be told from an identifier, so primary data made only of such objects reads
 * as linkage. Seeding from it links only an `included` copy of that same
 * resource, which a resource document may not carry anyway (§Compound
 * Documents' one resource object per `type` and `id`).
 *
 * @internal
 */
export const isLinkageData = (
  primaries: ReadonlyArray<Parameters<typeof isIdentifierObject>[0]>,
): boolean =>
  Array.isReadonlyArrayNonEmpty(primaries) && Array.every(primaries, isIdentifierObject);

/**
 * Where the full-linkage walk starts (JSON:API 1.1 §Compound Documents): the
 * identifiers in the primary resources' relationships, or, when the primary
 * data is resource linkage, the primary identifiers themselves — an
 * identifier carries no relationships, so it would otherwise seed nothing.
 * `keyOf` and `linkageOf` are the caller's notion of identity and of edges,
 * as for {@link reachable}.
 *
 * @internal
 */
export const seeds = <A>(
  primaries: ReadonlyArray<A>,
  asLinkage: boolean,
  keyOf: (primary: A) => Iterable<string>,
  linkageOf: (primary: A) => Iterable<string>,
): ReadonlyArray<string> =>
  Array.flatMap(primaries, (primary) =>
    Array.fromIterable((asLinkage ? keyOf : linkageOf)(primary)),
  );

/**
 * The identities a resource object's `relationships` point at — the edges
 * full-linkage is computed over.
 *
 * @internal
 */
export const linkageOf = (
  resource: Record.ReadonlyRecord<string, unknown>,
): ReadonlyArray<string> => {
  const relationships = resource["relationships"];
  if (!isRecord(relationships)) return [];
  const out: Array<string> = [];
  const take = (value: Parameters<typeof identity>[0]): void => pushIdentity(value, out);
  Array.forEach(Record.keys(relationships), (name) => {
    const relationship = relationships[name];
    if (!isRecord(relationship)) return;
    const data = relationship["data"];
    if (globalThis.Array.isArray(data)) data.filter(isRecord).forEach(take);
    else if (isRecord(data)) take(data);
  });
  return out;
};

/**
 * The `included` members of a JSON document that cannot be reached from its
 * primary data through resource linkage, in document order — the violations
 * `spec/document/full-linkage` reports.
 *
 * The walk is the builders' ({@link reachable} from {@link seeds}, shared so
 * the two cannot drift apart): from the primary identifiers when the primary
 * data is resource linkage ({@link isLinkageData}), else from the primary
 * resources' relationships. Identity and linkage are over arbitrary JSON:
 * {@link identity} keys a member by `type` and `id`, or by `lid` when it has
 * no `id`, and {@link linkageOf} reads the identifiers a member's
 * relationships name (a `null`, empty, meta-only or links-only relationship
 * names none). A member with no identity at all can never be reached, so it
 * is always reported; a key the document does not include ends its branch. Of
 * two members with the same identity, the later one's linkage is the one
 * followed.
 *
 * `fields` is the request's sparse fieldsets, by type (`fields[TYPE]`, each
 * set as its names), and carries the spec's one exemption: full linkage is
 * waived "when relationship fields that would otherwise contain linkage data
 * are excluded due to sparse fieldsets" (§Compound Documents). The wire
 * cannot show what an excluded relationship would have linked, nor which
 * relationships a type has, so once the walk reaches a resource object —
 * primary or `included` — of a type `fields` names, any of its relationships
 * may be one the fieldset excluded, and no member is reported. Without
 * `fields`, or when the walk reaches no resource of a type it names, every
 * unreached member is.
 *
 * @internal
 */
export const unlinkedIncluded = (
  document: Schema.JsonObject,
  fields?: Readonly<Record<string, ReadonlyArray<string>>>,
): ReadonlyArray<Schema.JsonObject> => {
  const included = document["included"];
  if (!isJsonArray(included)) return [];
  const data = document["data"];
  const primaries = isJsonArray(data)
    ? Array.filter(data, isJsonObject)
    : isJsonObject(data)
      ? [data]
      : [];
  const members = Array.filter(included, isJsonObject);
  // Each member with its identity, read once.
  const keyed = Array.map(members, (resource) => ({ resource, key: identity(resource) }));
  const byIdentity = MutableHashMap.empty<string, Schema.JsonObject>();
  Array.forEach(keyed, ({ resource, key }) => {
    if (Option.isSome(key)) MutableHashMap.set(byIdentity, key.value, resource);
  });
  const asLinkage = isLinkageData(primaries);
  const start = seeds(primaries, asLinkage, identities, linkageOf);
  const linked = reachable(start, (key) =>
    Option.match(MutableHashMap.get(byIdentity, key), { onNone: () => [], onSome: linkageOf }),
  );
  const isLinked = ({ key }: (typeof keyed)[number]): boolean =>
    Option.exists(key, (key) => MutableHashSet.has(linked, key));
  // The exemption: a resource the walk reaches whose type has a fieldset may
  // have had relationships excluded, whose linkage the wire no longer shows.
  const fieldsetOn = (resource: Schema.JsonObject): boolean => {
    const type = resource["type"];
    return fields !== undefined && Predicate.isString(type) && Object.hasOwn(fields, type);
  };
  const reached = [
    ...(asLinkage ? [] : primaries),
    ...Array.filterMap(keyed, (member) =>
      isLinked(member) ? Result.succeed(member.resource) : Result.failVoid,
    ),
  ];
  if (Array.some(reached, fieldsetOn)) return [];
  return Array.filterMap(keyed, (member) =>
    isLinked(member) ? Result.failVoid : Result.succeed(member.resource),
  );
};

/**
 * The sparse fieldsets a request's query parameters name, by type, for
 * {@link unlinkedIncluded}: each `fields[TYPE]` parameter's names, split on
 * commas, a repeated parameter's values merged, an empty value (`fields[TYPE]=`)
 * the empty set. `pairs` are the query's `[name, value]` pairs, decoded.
 *
 * @internal
 */
export const requestedFieldsets = (
  pairs: Iterable<readonly [string, string]>,
): Readonly<Record<string, ReadonlyArray<string>>> => {
  // `assign` keeps a `__proto__` type an own member, which `Arr.groupBy`'s
  // plain assignment would not.
  const out: Record<string, ReadonlyArray<string>> = {};
  return Array.reduce(Array.fromIterable(pairs), out, (fieldsets, [name, value]) => {
    const type = /^fields\[([^[\]]*)\]$/.exec(name)?.[1];
    if (type === undefined) return fieldsets;
    const names = value.split(",").filter((field) => field !== "");
    const existing = Object.hasOwn(fieldsets, type) ? fieldsets[type] : undefined;
    assign(fieldsets, type, existing === undefined ? names : [...existing, ...names]);
    return fieldsets;
  });
};

/**
 * The identifiers a linkage value carries: one for a to-one relationship's
 * object, each of a to-many's array, none for `null`.
 *
 * @internal
 */
export const identifiersOf = (
  linkage: Handlers.LinkageValue,
): ReadonlyArray<Handlers.ResourceIdentifierValue> =>
  Predicate.isNull(linkage) ? [] : "type" in linkage ? [linkage] : linkage;
