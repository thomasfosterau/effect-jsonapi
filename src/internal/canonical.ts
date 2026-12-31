/**
 * The canonical query string: one key order and one percent-encoding for
 * every query family, so a decoded query has exactly one wire spelling
 * (`Query.canonical`, the pagination link builders, and Legation's
 * subscription / cache identities all go through here).
 *
 * @internal
 */
import * as Record from "effect/Record";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as SchemaAST from "effect/SchemaAST";
import { compareCodePoints, isFilterKey, keySegments, orderOf } from "./filter.js";

/** One flat `(key, value)` query pair, both sides un-encoded. */
export type Pair = readonly [key: string, value: string];

/**
 * The canonical order of the families: `include`, `fields[*]`, `filter[*]`,
 * `sort`, `page[*]`, then anything else. The ranks are spaced so a caller
 * can slot a family's pairs into an already-ordered list.
 */
const rank = (key: string): 0 | 1 | 2 | 3 | 4 | 5 =>
  key === "include"
    ? 0
    : key.startsWith("fields[")
      ? 1
      : isFilterKey(key)
        ? 2
        : key === "sort"
          ? 3
          : key.startsWith("page[")
            ? 4
            : 5;

const byKey = (left: Pair, right: Pair): number => compareCodePoints(left[0], right[0]);

// Whether a `filter[...]` key is in the grammar's group form (three bracket
// segments): `filter[g0][group][conjunction]`, `filter[c0][condition][path]`.
const isGroupFormKey = (key: string): boolean =>
  Option.exists(keySegments(key), (segments) => segments.length >= 3);

/**
 * The wire keys a schema declares, in declaration order — the property
 * signatures of its encoded (flat) shape — or none when the encoded side is
 * not an object literal.
 */
export const declaredKeys = (ast: SchemaAST.AST): ReadonlyArray<string> => {
  const encoded = SchemaAST.toEncoded(ast);
  return SchemaAST.isObjects(encoded)
    ? encoded.propertySignatures.map((signature) => String(signature.name))
    : [];
};

/**
 * One encoded member of a flat query: a JSON value, or none when it is absent.
 *
 * @internal
 */
export type FlatValue = Option.Option<unknown>;

/**
 * An encoded flat query: each key's JSON value, any of them absent. Values
 * without a flat wire form are omitted, so any record is accepted.
 *
 * @internal
 */
export type FlatQuery = Record.ReadonlyRecord<string, unknown>;

// The pairs of one encoded key: a scalar is one pair; an array is one pair
// per item — the repeated-key spelling `UrlParams.toRecord` decodes back to
// an array — except `include`, whose comma form is the schema's own encoding
// of the set (the query schema already joins it; a consumer's flat schema
// may not have). An absent member, `null` and a JSON object have no flat wire
// form and are omitted.
const pairsOf = (key: string, member: FlatValue): ReadonlyArray<Pair> => {
  if (Option.isNone(member) || member.value === null) return [];
  const value = member.value;
  if (Predicate.isString(value)) return [[key, value]];
  if (Predicate.isNumber(value) || Predicate.isBoolean(value)) return [[key, String(value)]];
  if (globalThis.Array.isArray(value)) {
    return key === "include"
      ? [[key, value.map(String).join(",")]]
      : value.map((item) => [key, String(item)]);
  }
  return [];
};

/**
 * Orders the pairs of an encoded flat query canonically:
 *
 * 1. `include`
 * 2. `fields[*]`, sorted by key (code-point order)
 * 3. `filter[*]`, in the grammar's canonical order: shorthand keys sorted by
 *    key (code-point order — the order the filter encoder already emits,
 *    which also settles the per-key escape hatch), the group form in the
 *    encoder's pre-order (ids are meaningful, so it is never re-sorted)
 * 4. `sort`
 * 5. `page[*]`, in the order the page strategy declares its keys (`offset,
 *    limit` / `number, size` / `cursor, size` — the order the pagination
 *    link builders emit), keys the schema does not declare after them, sorted
 * 6. everything else (a consumer's own flat keys), sorted by key
 *
 * `undefined`, `null` and JSON object values are omitted (an object has no
 * flat wire form); an empty string is kept
 * (`key=`); an array is the repeated key, one pair per item in order
 * (`include` excepted: the comma form). Sorting is stable, so a repeated
 * key's items keep their order.
 */
export const orderPairs = (
  flat: FlatQuery,
  declared: ReadonlyArray<string> = [],
): ReadonlyArray<Pair> => {
  const families: [Array<Pair>, Array<Pair>, Array<Pair>, Array<Pair>, Array<Pair>, Array<Pair>] = [
    [],
    [],
    [],
    [],
    [],
    [],
  ];
  Array.forEach(Record.toEntries(flat), ([key, value]) => {
    families[rank(key)].push(...pairsOf(key, Option.fromUndefinedOr(value)));
  });
  const [include, fields, filter, sort, page, other] = families;
  const keyOrder = orderOf(byKey);
  const position = (key: string): number => {
    const index = declared.indexOf(key);
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  };
  return [
    ...include,
    ...Array.sort(fields, keyOrder),
    ...(filter.some(([key]) => isGroupFormKey(key)) ? filter : Array.sort(filter, keyOrder)),
    ...sort,
    ...Array.sort(
      page,
      orderOf<Pair>((left, right) => position(left[0]) - position(right[0]) || byKey(left, right)),
    ),
    ...Array.sort(other, keyOrder),
  ];
};

// RFC 3986 percent-encoding (`encodeURIComponent`: spaces are `%20`, never
// `+`; commas `%2C`), with the family brackets left readable in keys.
const encodeKey = (key: string): string =>
  encodeURIComponent(key).replace(/%5B/g, "[").replace(/%5D/g, "]");

/**
 * Serialises ordered pairs to a query string (no leading `?`): each key and
 * value percent-encoded, `[` / `]` left unescaped in keys, pairs joined with
 * `&`.
 */
export const serialise = (pairs: Iterable<Pair>): string =>
  globalThis.Array.from(
    pairs,
    ([key, value]) => `${encodeKey(key)}=${encodeURIComponent(value)}`,
  ).join("&");

/**
 * Slots a page cursor's pairs into an already canonically ordered pair list:
 * any `page[*]` pairs the list carries are replaced, and the cursor takes the
 * `page` family's position (after `sort`, before a consumer's own keys).
 */
export const withPagePairs = (
  query: ReadonlyArray<Pair>,
  page: ReadonlyArray<Pair>,
): ReadonlyArray<Pair> => {
  const before: Array<Pair> = [];
  const after: Array<Pair> = [];
  Array.forEach(query, (pair) => {
    const rankValue = rank(pair[0]);
    if (rankValue < 4) before.push(pair);
    else if (rankValue > 4) after.push(pair);
  });
  return [...before, ...page, ...after];
};
