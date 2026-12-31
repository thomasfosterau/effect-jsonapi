/**
 * Typed JSON:API query parameters.
 *
 * Models the spec's query parameter families as typed schemas derived from a
 * resource definition:
 *
 *   - `include`   — compound document inclusion paths (`?include=author,comments.author`)
 *   - `fields`    — sparse fieldsets (`?fields[articles]=title,body`)
 *   - `sort`      — sort fields (`?sort=-createdAt,title`)
 *   - `page`      — pagination (`?page[offset]=0&page[limit]=10`)
 *   - `filter`    — filtering (`?filter[status]=open&filter[age][gt]=18`, the
 *                   filter grammar over the resource's declaration, or a
 *                   user-defined per-key map)
 *
 * On the wire these are flat, bracket-keyed string parameters; handlers see an
 * ergonomic nested, fully-decoded shape:
 *
 * ```ts skip-type-checking
 * {
 *   include?: ReadonlyArray<"author" | "comments" | "comments.author">   // from the relationship graph
 *   fields?:  { articles?: ReadonlyArray<"title" | "body" | "author" | "comments">, ... }
 *   sort?:    ReadonlyArray<{ field: "title" | ..., direction: "asc" | "desc" }>
 *   page?:    { offset?: number, limit?: number }
 *   filter?:  Filter.Ast<{ status: string, age: number }>                 // `filter: true`
 * }
 * ```
 *
 * Illegal values (unknown include paths, unknown sparse-fieldset names,
 * unknown sort fields, unknown filter fields or operators, bad filter
 * literals) fail decoding, which HttpApi surfaces as a 400 — the
 * spec-compliant response.
 *
 * Every comma-separated family — `include`, `fields[TYPE]`, `sort` — accepts
 * both spellings of the same set: the spec's comma grammar (`?include=a,b`)
 * and the repeated key (`?include=a&include=b`) that `UrlParams.toRecord`
 * decodes to an array, in any mix. Both decode identically; encoding always
 * emits the comma form. `filter[*]` accepts the repeated key too, at the
 * grammar's list-valued positions. An empty
 * segment from a stray comma (`?include=a,,b`, `?include=a,b,`) is dropped
 * rather than treated as an item: both decode as `["a", "b"]`.
 *
 * A decoded query has exactly one wire spelling, the **canonical query
 * string** ({@link canonical}): the families in a fixed order, each key
 * sorted or in its codec's canonical order, RFC 3986 percent-encoded. It is
 * what a collection document's `self` link carries and what a consumer can
 * use as the identity of a query.
 *
 * @since 0.1.0
 */
import * as Predicate from "effect/Predicate";
import type * as SchemaAST from "effect/SchemaAST";
import type * as Types from "effect/Types";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as ApiError from "./ApiError.js";
import type { Ast, CustomNodes, Dialect, DialectIssue, Node, TextOperator } from "./Filter.js";
import { Ast as AstSchema, bracket, isDialect, PROFILE_URI } from "./Filter.js";
import type { AnySurface, SurfaceFor } from "./Include.js";
import { definedMember } from "./internal/members.js";
import type { Pair as CanonicalPair } from "./internal/canonical.js";
import { declaredKeys, orderPairs, serialise as serialisePairs } from "./internal/canonical.js";
import {
  CommaSeparated,
  flatten,
  nest,
  Repeatable,
  renamedLiterals,
  repeatable,
  Sort as SortCodec,
} from "./internal/codecs.js";
import type { FieldCodec, FieldCodecs } from "./internal/filter.js";
import {
  dialectContext,
  isFilterKey,
  listCheck,
  literalEncoder,
  operatorCheck,
  prepare,
  renameFields,
  toWire,
} from "./internal/filter.js";
import type {
  ExpandFamilies,
  IncludedResources,
  IncludeEnabled,
  LegalIncludePaths,
} from "./internal/includeGraph.js";
import { includePathsFor, keyPath, wirePath } from "./internal/includeGraph.js";
import type { IncludeArgument } from "./internal/sparse.js";
import { fieldsetResources } from "./internal/sparse.js";
import { isFamily, vocabularyAnnotation, vocabularyAnnotations } from "./internal/vocabulary.js";
import type {
  Any,
  AttributeKeys,
  CountableKeys,
  SortKeys,
  FieldKeys,
  Filterable,
  FilterableKeys,
  FilterCustomOperators,
  FilterOperators,
  IncludeDepth,
  IncludePath,
  IncludePathsTo,
} from "./Resource.js";
import { attributeKeys, countableKeys, fieldKeys, filterable } from "./Resource.js";
import { declarationError } from "./internal/errors.js";
import type { FieldsOf as PageFieldsOf, PageOption } from "./internal/pagination.js";
import { capOf, fieldsOf, MAX_SIZE } from "./internal/pagination.js";
import type { NoMembers } from "./Document.js";

// ---------------------------------------------------------------------------
// Pagination strategies
// ---------------------------------------------------------------------------

/**
 * Common pagination strategies, ready to pass as the `page` query option.
 * Each key becomes a `page[<key>]` query parameter.
 *
 * Custom strategies are plain `Schema.Struct.Fields` whose values decode from
 * strings.
 */
const PageInt = Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
// A page size: at most `Pagination.MAX_SIZE`, so a client cannot ask for the
// whole collection.
const PageSize = PageInt.check(Schema.isLessThanOrEqualTo(MAX_SIZE));

/**
 * Options for the {@link Page.offset} pagination factory.
 *
 * Like the constant {@link Page.Offset}, the factory is bounded (a `maxLimit`
 * DoS guard, 100 unless raised); it can also fill in decode defaults, and decode from plain numbers
 * (`fromString: false`) for hosts that coerce query strings at the transport
 * layer and reuse the schema as a numeric call-site input.
 *
 * @since 0.3.0
 * @category models
 */
export interface OffsetPageOptions {
  /**
   * Upper bound on `limit` (inclusive) — a DoS guard. Defaults to
   * `Pagination.MAX_SIZE` (100); `Infinity` lifts the cap, letting a client
   * ask for every item.
   */
  readonly maxLimit?: number;
  /** Lower bound on `limit` (inclusive). Defaults to 1. */
  readonly minLimit?: number;
  /** Decode default for `limit` when the wire key is absent. Omit → field stays `optionalKey`. */
  readonly defaultLimit?: number;
  /** Decode default for `offset`. Omit → field stays `optionalKey`. */
  readonly defaultOffset?: number;
  /**
   * `true` (default): fields decode from query strings (`FiniteFromString`, as `Page.Offset`).
   * `false`: plain numbers (`Schema.Finite`) — for hosts that coerce strings at the transport layer
   * and reuse the schema as a numeric input.
   */
  readonly fromString?: boolean;
}

/**
 * Options for the {@link Page.number} pagination factory — the page-number twin
 * of {@link OffsetPageOptions}, with bounds and defaults applied to the `size`
 * field and a decode default for the `number` field.
 *
 * @since 0.3.0
 * @category models
 */
export interface NumberPageOptions {
  /**
   * Upper bound on `size` (inclusive) — a DoS guard. Defaults to
   * `Pagination.MAX_SIZE` (100); `Infinity` lifts the cap, letting a client
   * ask for every item.
   */
  readonly maxSize?: number;
  /** Lower bound on `size` (inclusive). Defaults to 1. */
  readonly minSize?: number;
  /** Decode default for `size` when the wire key is absent. Omit → field stays `optionalKey`. */
  readonly defaultSize?: number;
  /** Decode default for `number`. Omit → field stays `optionalKey`. */
  readonly defaultNumber?: number;
  /**
   * `true` (default): fields decode from query strings (`FiniteFromString`, as `Page.Number`).
   * `false`: plain numbers (`Schema.Finite`) — for hosts that coerce strings at the transport layer.
   */
  readonly fromString?: boolean;
}

// The leaf schema a factory field is built from: a plain number when the caller
// opts out of string decoding, otherwise the wire-string `FiniteFromString`.
type PageLeaf<O extends { readonly fromString?: boolean }> = O extends {
  readonly fromString: false;
}
  ? typeof Schema.Finite
  : typeof Schema.FiniteFromString;

// `true` when `O` carries a concrete (non-`undefined`) value for key `K`.
type HasDefaultKey<O, K extends PropertyKey> = K extends keyof O
  ? [O[K]] extends [undefined]
    ? false
    : true
  : false;

// A defaulted key decodes to a required value (`withDecodingDefaultKey`); an
// un-defaulted key stays optional (`optionalKey`).
type PageField<L extends Schema.Top, HasDefault extends boolean> = HasDefault extends true
  ? Schema.withDecodingDefaultKey<L>
  : Schema.optionalKey<L>;

/**
 * The `{ offset, limit }` field-map produced by {@link Page.offset} for a given
 * options object.
 *
 * @since 0.3.0
 * @category models
 */
export type OffsetPageFields<O extends OffsetPageOptions> = {
  readonly offset: PageField<PageLeaf<O>, HasDefaultKey<O, "defaultOffset">>;
  readonly limit: PageField<PageLeaf<O>, HasDefaultKey<O, "defaultLimit">>;
};

/**
 * The `{ number, size }` field-map produced by {@link Page.number} for a given
 * options object.
 *
 * @since 0.3.0
 * @category models
 */
export type NumberPageFields<O extends NumberPageOptions> = {
  readonly number: PageField<PageLeaf<O>, HasDefaultKey<O, "defaultNumber">>;
  readonly size: PageField<PageLeaf<O>, HasDefaultKey<O, "defaultSize">>;
};

// Wraps a leaf in `optionalKey`, or — when a default is supplied — in
// `withDecodingDefaultKey`. `withDecodingDefaultKey` takes the *encoded*
// default, so a string-coercing field needs a STRING default and a plain-number
// field a number default.
// A page strategy's fields with their options erased.
type PageFields<Keys extends string> = { readonly [K in Keys]: Schema.Top };

const withPageDefault = (
  leaf: Schema.Top,
  value: Option.Option<number>,
  fromString: boolean,
): Schema.Top =>
  Option.match(value, {
    onNone: () => Schema.optionalKey(leaf),
    onSome: (value) =>
      leaf.pipe(Schema.withDecodingDefaultKey(Effect.succeed(fromString ? String(value) : value))),
  });

// A page-size leaf: an integer from `min`, and up to `max` unless it is `Infinity`.
const sizeLeaf = (
  base: typeof Schema.FiniteFromString | typeof Schema.Finite,
  min: number,
  max: number,
): Schema.Top =>
  Option.match(capOf(max), {
    onNone: () => base.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(min)),
    onSome: (cap) =>
      base.check(
        Schema.isInt(),
        Schema.isGreaterThanOrEqualTo(min),
        Schema.isLessThanOrEqualTo(cap),
      ),
  });

function offsetPage<const O extends OffsetPageOptions = NoMembers>(
  options?: O,
): OffsetPageFields<O>;
// Erased: each leaf is wrapped as `OffsetPageFields` reads from the options.
function offsetPage(options?: OffsetPageOptions): PageFields<"offset" | "limit"> {
  const {
    maxLimit = MAX_SIZE,
    minLimit = 1,
    defaultLimit,
    defaultOffset,
    fromString = true,
  } = options ?? {};
  const base = fromString ? Schema.FiniteFromString : Schema.Finite;
  const offsetLeaf = base.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
  const limitLeaf = sizeLeaf(base, minLimit, maxLimit);
  return {
    offset: withPageDefault(offsetLeaf, Option.fromUndefinedOr(defaultOffset), fromString),
    limit: withPageDefault(limitLeaf, Option.fromUndefinedOr(defaultLimit), fromString),
  };
}

function numberPage<const O extends NumberPageOptions = NoMembers>(
  options?: O,
): NumberPageFields<O>;
// Erased: each leaf is wrapped as `NumberPageFields` reads from the options.
function numberPage(options?: NumberPageOptions): PageFields<"number" | "size"> {
  const {
    maxSize = MAX_SIZE,
    minSize = 1,
    defaultSize,
    defaultNumber,
    fromString = true,
  } = options ?? {};
  const base = fromString ? Schema.FiniteFromString : Schema.Finite;
  // Page numbers are 1-based.
  const numberLeaf = base.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));
  return {
    number: withPageDefault(numberLeaf, Option.fromUndefinedOr(defaultNumber), fromString),
    size: withPageDefault(
      sizeLeaf(base, minSize, maxSize),
      Option.fromUndefinedOr(defaultSize),
      fromString,
    ),
  };
}

/**
 * Common pagination strategies, ready to pass as the `page` query option.
 * Each key becomes a `page[<key>]` query parameter, and each
 * `Page.Offset` / `Page.Number` / `Page.Cursor` value is a
 * `Schema.Struct.Fields` whose members decode from strings.
 *
 * The constants' page sizes (`limit`, `size`) are capped at
 * `Pagination.MAX_SIZE` (100), a DoS guard. For another cap, decode defaults
 * or plain-number decoding, use the {@link Page.offset} and
 * {@link Page.number} factories instead of the constants.
 *
 * Custom strategies are plain `Schema.Struct.Fields` whose values decode from
 * strings.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Endpoint, Query, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String }
 * })
 *
 * // enable offset/limit pagination on a list endpoint
 * Endpoint.list(Article, { page: Query.Page.Offset })
 *
 * // ...or a bounded, defaulted variant
 * Endpoint.list(Article, { page: Query.Page.offset({ maxLimit: 100, defaultLimit: 25 }) })
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const Page = {
  /** `?page[offset]=0&page[limit]=10`, `limit` at most 100 */
  Offset: {
    offset: Schema.optionalKey(PageInt),
    limit: Schema.optionalKey(PageSize),
  },
  /** `?page[number]=2&page[size]=25`, `size` at most 100 */
  Number: {
    number: Schema.optionalKey(PageInt),
    size: Schema.optionalKey(PageSize),
  },
  /** `?page[cursor]=opaque&page[size]=25`, `size` at most 100 */
  Cursor: {
    cursor: Schema.optionalKey(Schema.String),
    size: Schema.optionalKey(PageSize),
  },
  /**
   * A configurable `{ offset, limit }` field-map: the bounded / defaulted /
   * coercion-flexible variant of {@link Page.Offset}.
   *
   * - **Bounded** — `maxLimit` (default 100; `Infinity` for none) caps `limit` (a DoS guard);
   *   `minLimit` (default 1) floors it.
   * - **Defaulted** — `defaultLimit` / `defaultOffset` fill in on decode when the wire key is
   *   absent, so downstream code sees concrete numbers; omit one to leave that field optional.
   * - **Coercion-flexible** — `fromString: false` builds the fields from plain `Schema.Finite`
   *   (encoded = number) instead of `FiniteFromString` (encoded = string), so the same schema
   *   works both as a numeric call-site input and behind a transport that coerces query strings.
   *
   * @example
   * ```ts
   * import { Schema } from "effect"
   * import { Query } from "@thomasfosterau/effect-jsonapi"
   *
   * const page = Schema.Struct(Query.Page.offset({ maxLimit: 100, defaultLimit: 25 }))
   * Schema.decodeUnknownSync(page)({}) // → { limit: 25 }
   * ```
   *
   * @since 0.3.0
   * @category constructors
   */
  offset: offsetPage,
  /**
   * A configurable `{ number, size }` field-map: the page-number twin of
   * {@link Page.offset}. `maxSize` (default 100; `Infinity` for none) /
   * `minSize` / `defaultSize` bound and default the page size; `defaultNumber`
   * defaults the (1-based) page number.
   *
   * @example
   * ```ts
   * import { Schema } from "effect"
   * import { Query } from "@thomasfosterau/effect-jsonapi"
   *
   * const page = Schema.Struct(Query.Page.number({ maxSize: 100, defaultSize: 25 }))
   * Schema.decodeUnknownSync(page)({}) // → { size: 25 }
   * ```
   *
   * @since 0.3.0
   * @category constructors
   */
  number: numberPage,
} as const;

// ---------------------------------------------------------------------------
// General key bracketing
// ---------------------------------------------------------------------------

// Marker recording, for a schema `bracketKeys` produced, the *original* flat
// struct it was built from and every rename applied to it so far — named in
// the library's own `~`-prefixed style for a non-public protocol member (see
// `decodeTo`'s `"~type.make.in"` etc.). Kept as the base (never the previous
// call's own wire struct) so a further `bracketKeys` call always renames a
// stable set of decoded field names, and re-derives the *whole* wire shape in
// one `Schema.encodeKeys` pass rather than nesting renames — nesting would
// require iterating a previous call's already-renamed keys, silently losing
// its bracketing the moment a later mapping didn't happen to repeat it.
const BRACKETED = "~bracketed" as const;

interface BracketedState<S extends Schema.Struct<Schema.Struct.Fields>> {
  readonly struct: S;
  readonly mapping: { readonly [key: string]: string };
}

/**
 * The schema {@link bracketKeys} returns: `S` with the given keys' *encoded*
 * form renamed under a bracket prefix, carrying enough of the composition —
 * the original struct and every rename applied to it so far — that a further
 * {@link bracketKeys} call composes onto it correctly.
 *
 * @since 0.15.0
 * @category models
 */
export interface BracketedKeys<
  S extends Schema.Struct<Schema.Struct.Fields>,
  Mapping extends { readonly [K in keyof S["fields"]]?: string },
> extends Schema.encodeKeys<S, Mapping> {
  readonly [BRACKETED]: BracketedState<S>;
}

// Any `BracketedKeys`, whatever struct and mapping it was built from.
type AnyBracketedKeys = BracketedKeys<
  Schema.Struct<Schema.Struct.Fields>,
  { readonly [key: string]: string }
>;

// The struct a (possibly already-bracketed) schema was built from.
type BracketedBase<S> =
  S extends BracketedKeys<infer B, infer _Mapping>
    ? B
    : S extends Schema.Struct<Schema.Struct.Fields>
      ? S
      : never;

// The rename mapping a (possibly already-bracketed) schema carries so far.
type BracketedMapping<S> = S extends BracketedKeys<infer _B, infer M> ? M : NoMembers;

// The mapping one `bracketKeys(prefix, keys)` call itself contributes.
type PrefixMapping<Prefix extends string, Keys extends ReadonlyArray<PropertyKey>> = {
  readonly [K in Keys[number] as K extends string ? K : never]: `${Prefix}[${K & string}]`;
};

/**
 * Re-keys an arbitrary set of a **flat** query struct's *encoded* keys under a
 * bracket prefix — `Query.bracketKeys("page", ["offset", "limit"])` renames
 * `offset` ↔ `page[offset]`, `limit` ↔ `page[limit]` — leaving the decoded
 * type, and every other field's wire key, untouched. It is the general form
 * of {@link bracketPageKeys}: any prefix (`page`, `filter`, `fields`, or one
 * of your own) and any subset of the struct's keys, not just `offset` /
 * `limit`.
 *
 * This is the standalone counterpart to {@link schema}'s family options.
 * Where `Query.schema(resource, { page, filter })` composes the whole query
 * and *nests* each family under its own key, this combinator only renames
 * keys of a struct you already own — for consumers whose list-input contract
 * merges several families **flat** into one struct (a `{ limit, offset,
 * status, … }` the rest of their application consumes directly) rather than
 * composing through `Query.schema`.
 *
 * **Composing several prefixes onto one struct.** Pipe more than one call:
 * each renames a disjoint subset of the *original* struct's keys, and the
 * result's decoded and encoded types reflect every rename applied so far —
 * `.pipe(Query.bracketKeys("page", [...]), Query.bracketKeys("filter", [...]))`
 * is not `Schema.Top`, it is the struct with both families bracketed.
 *
 * Built on `Schema.encodeKeys`, the canonical Effect key-rename: only the
 * *encoded* side changes, so call-site inputs and handler-visible values keep
 * the flat shape. `HttpApiEndpoint` coerces the bracket leaves to and from
 * their string wire form, so fields built from either the `Query.Page`
 * constants or a plain-number factory (`fromString: false`) work.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Query } from "@thomasfosterau/effect-jsonapi"
 *
 * // A flat list input: pagination and a filter merged alongside each other.
 * const ListArticles = Schema.Struct({
 *   ...Query.Page.offset({ maxLimit: 100, fromString: false }),
 *   authorId: Schema.optionalKey(Schema.String),
 *   status: Schema.optionalKey(Schema.String)
 * })
 *
 * const wire = ListArticles.pipe(
 *   Query.bracketKeys("page", ["offset", "limit"]),
 *   Query.bracketKeys("filter", ["status"])
 * )
 *
 * // Only `offset`/`limit` and `status` are bracketed; `authorId` stays flat.
 * Schema.decodeUnknownSync(wire)({
 *   "page[offset]": 20,
 *   "page[limit]": 10,
 *   "filter[status]": "open",
 *   authorId: "9"
 * })
 * // → { offset: 20, limit: 10, status: "open", authorId: "9" }
 * ```
 *
 * @since 0.15.0
 * @category combinators
 */
export const bracketKeys = <
  S extends Schema.Struct<Schema.Struct.Fields> | AnyBracketedKeys,
  const Prefix extends string,
  const Keys extends ReadonlyArray<Extract<keyof BracketedBase<S>["fields"], string>>,
>(
  prefix: Prefix,
  keys: Keys,
) => {
  function bracket(
    schema: S,
  ): BracketedKeys<BracketedBase<S>, BracketedMapping<S> & PrefixMapping<Prefix, Keys>>;
  // The result is `encodeKeys` over the original struct and the composed
  // mapping, which `BracketedBase` / `BracketedMapping` / `PrefixMapping`
  // mirror at the type level; the implementation signature erases `S`.
  function bracket(schema: Schema.Struct<Schema.Struct.Fields> | AnyBracketedKeys): Schema.Top {
    const state: BracketedState<Schema.Struct<Schema.Struct.Fields>> =
      BRACKETED in schema ? schema[BRACKETED] : { struct: schema, mapping: {} };
    const struct = state.struct;
    const mapping = { ...state.mapping };
    Array.forEach(keys, (key) => {
      mapping[key] = `${prefix}[${key}]`;
    });
    const wire = struct.pipe(Schema.encodeKeys(mapping));
    return Object.assign(wire, { [BRACKETED]: { struct, mapping } });
  }
  return bracket;
};

/**
 * The struct shape {@link bracketPageKeys} accepts: any struct carrying
 * `offset` and `limit` fields, whatever else it also carries.
 *
 * @since 0.7.0
 * @category models
 */
export interface OffsetPageStruct extends Schema.Struct<Schema.Struct.Fields> {
  readonly fields: {
    readonly limit: Schema.Top;
    readonly offset: Schema.Top;
  };
}

/**
 * The schema {@link bracketPageKeys} returns: `S` with only its `offset` /
 * `limit` *encoded* keys renamed to the JSON:API bracket family.
 *
 * @since 0.7.0
 * @category models
 */
export interface BracketPageKeys<S extends OffsetPageStruct> extends Schema.encodeKeys<
  S,
  {
    readonly limit: "page[limit]";
    readonly offset: "page[offset]";
  }
> {}

/**
 * Re-keys a **flat** query struct's page cursor to the spec-canonical JSON:API
 * bracket family on the wire — `offset` ↔ `page[offset]`, `limit` ↔
 * `page[limit]` — leaving the decoded type, and every other field's wire key,
 * untouched.
 *
 * This is the standalone counterpart to {@link schema}'s `page` option. Where
 * `Query.schema(resource, { page })` composes the whole query (`include` /
 * `fields` / `sort` / `page` / `filter`) and *nests* the decoded cursor under a
 * `page` key, this combinator only renames two encoded keys of a struct you
 * already own — for consumers whose list-input contract merges pagination
 * **flat** alongside their own filter fields (a `{ limit, offset, … }` the rest
 * of their application consumes directly) rather than composing through
 * `Query.schema`. The bracket keys are the same family
 * {@link Handlers.offsetPaginationLinks} emits, so a client following a `next`
 * link decodes straight back into `{ offset, limit }`.
 *
 * A thin, pre-0.15 specialisation of the general {@link bracketKeys} —
 * `Query.bracketPageKeys(s)` is exactly `s.pipe(Query.bracketKeys("page", ["offset", "limit"]))`.
 * Reach for {@link bracketKeys} directly when you need a different prefix, a
 * different key set, or to compose more than one bracketed family onto the
 * same struct.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Query } from "@thomasfosterau/effect-jsonapi"
 *
 * // A flat list input: pagination merged alongside an application filter.
 * const ListArticles = Schema.Struct({
 *   ...Query.Page.offset({ maxLimit: 100, fromString: false }),
 *   authorId: Schema.optionalKey(Schema.String)
 * })
 *
 * const wire = Query.bracketPageKeys(ListArticles)
 *
 * // Only the page cursor is bracketed; `authorId` keeps its flat wire key.
 * Schema.decodeUnknownSync(wire)({ "page[offset]": 20, "page[limit]": 10, authorId: "9" })
 * // → { offset: 20, limit: 10, authorId: "9" }
 * ```
 *
 * @since 0.7.0
 * @category combinators
 */
export function bracketPageKeys<S extends OffsetPageStruct>(schema: S): BracketPageKeys<S>;
// `BracketPageKeys<S>` extends exactly the `Schema.encodeKeys` instantiation
// `bracketKeys("page", ["offset", "limit"])` builds, and resolves to it for
// every concrete `S` — but the two can't be proven comparable while `S` is
// still generic, nor can `bracketKeys`'s own key-membership check run against
// a struct type that is itself still generic; the implementation signature
// erases `S`.
export function bracketPageKeys(schema: Schema.Struct<Schema.Struct.Fields>): Schema.Top {
  return schema.pipe(bracketKeys("page", ["offset", "limit"]));
}

// ---------------------------------------------------------------------------
// Feature schemas
// ---------------------------------------------------------------------------

// Normalises "one resource or several" to an array (heterogeneous endpoints
// pass several).
const toResources = <Res extends Any>(resource: Res | ReadonlyArray<Res>): ReadonlyArray<Res> =>
  Array.ensure(resource);

/**
 * Constrains the `include` paths an endpoint advertises.
 *
 * The default derivation is the resource's whole relationship graph to a depth
 * of 2 — a boolean "include is on". That is the right answer when every path in
 * the graph is resolvable, and the wrong one when it isn't: advertising a path
 * a resolver can't populate answers `200` with an empty `included`, which is
 * less useful to a client than the `400` an unknown path already produces.
 *
 * Pass `paths` for an explicit allow-list, `depth` to bound the derivation
 * (`1` — direct relationships only, `2` — the default, `3`), or both, in which
 * case `paths` wins.
 *
 * @since 0.9.0
 * @category models
 */
export interface IncludeOptions<Res extends Any> {
  /** The exact set of legal paths. Anything else fails decoding (→ 400). */
  readonly paths?: ReadonlyArray<IncludePathsTo<Res, 3>>;
  /** How many hops into the relationship graph to derive. Defaults to 2. */
  readonly depth?: IncludeDepth;
  /**
   * The discriminant an `Include.Surface` carries, declared here as `never` so
   * that a surface can never satisfy this arm of {@link IncludeOption}: a
   * surface's `paths` may well be legal paths of *another* resource, and
   * without this it would be silently accepted as that resource's allow-list
   * instead of being rejected as the wrong resource's surface.
   *
   * @internal
   */
  readonly "~@thomasfosterau/effect-jsonapi/include"?: never;
}

/**
 * The `include` option of a query configuration: `true` (the full graph at
 * depth 2), `false` (no `?include=` parameter), an {@link IncludeOptions}
 * object constraining the derivation, or an `Include.Surface` — a nested
 * declaration the whitelist, the `included` union and this parameter all
 * project from at once.
 *
 * @since 0.9.0
 * @category models
 */
export type IncludeOption<Res extends Any> = boolean | IncludeOptions<Res> | SurfaceFor<Res>;

/**
 * The `include` paths an {@link IncludeOption} legalises: a declared
 * `Include.Surface`'s paths or an explicit allow-list (both read off the
 * option's `paths`), else the graph derived to the requested depth, else the
 * depth-2 default.
 *
 * @since 0.9.0
 * @category type-level
 */
export type IncludePathsOf<Res extends Any, I> = LegalIncludePaths<Res, I>;

// The paths `Include` legalises for its `options`: those `IncludePathsOf`
// reads off a given option, else (`never`, the option omitted) the default
// depth-2 graph.
type IncludeOptionPaths<Res extends Any, O> = [O] extends [never]
  ? IncludePath<Res>
  : IncludePathsOf<Res, O>;

/**
 * The decoded `include` schema: a comma-separated list of relationship paths,
 * typed as the resource's legal path literals (2 hops into the relationship
 * graph, unless constrained) and validated at decode time. Accepts both the
 * comma form (`"a,b"`) and the repeated-key spelling (`["a", "b"]`,
 * `UrlParams.toRecord`'s shape for a repeated key) and any mix of the two.
 *
 * @since 0.1.0
 * @category models
 */
export interface Include<
  Res extends Any,
  Paths extends string = IncludePath<Res>,
> extends Schema.decodeTo<CommaSeparated<Schema.Literals<ReadonlyArray<Paths>>>, Repeatable> {}

/**
 * Creates the `include` schema for one resource (or, for heterogeneous
 * endpoints, several). Paths default to the relationship keys plus dotted paths
 * one further hop into the graph; anything else fails decoding (→ 400).
 *
 * Pass {@link IncludeOptions} to constrain that set — an explicit `paths`
 * allow-list, or a `depth` bound — for resources whose graph reaches further
 * than the endpoint can actually resolve.
 *
 * Pass an `Include.Surface` to legalise exactly a *declared* surface instead:
 * the same declaration then also derives the `included` union the success
 * document must carry, so the advertised paths and the resources a walk may
 * hoist cannot drift apart.
 *
 * Decodes either wire spelling of the same set — the comma form (`"a,b"`) or
 * the repeated-key spelling (`["a", "b"]`, `UrlParams.toRecord`'s shape for a
 * repeated key) — and any mix of the two; encoding always emits the comma
 * form.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Include, Query, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * const include = Query.Include(Article)
 * Schema.decodeUnknownSync(include)("author,comments.author")
 * // → ["author", "comments.author"]
 *
 * // the repeated-key spelling decodes to the same set
 * Schema.decodeUnknownSync(include)(["author", "comments.author"])
 * // → ["author", "comments.author"]
 *
 * // …or a deliberate subset: only the paths this endpoint can populate
 * const shallow = Query.Include(Article, { paths: ["author", "comments"] })
 * Schema.decodeUnknownSync(shallow)("author,comments")
 * // → ["author", "comments"]
 *
 * // …or a declared surface, which also derives the `included` union
 * const surface = Include.make(Article, {
 *   comments: Include.nested(Comment, { author: Person })
 * })
 * const declared = Query.Include(Article, surface)
 * Schema.decodeUnknownSync(declared)("comments.author")
 * // → ["comments.author"]
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function Include<Res extends Any, const O extends IncludeOptions<Res> | AnySurface = never>(
  resource: Res | ReadonlyArray<Res>,
  options?: O,
): Include<Res, IncludeOptionPaths<Res, O>>;
// Erased over the paths, which `IncludeOptionPaths` computes from the options.
export function Include(
  resource: Any | ReadonlyArray<Any>,
  options?: IncludeOptions<Any> | AnySurface,
): Schema.Top {
  const resources = toResources(resource);
  const paths = includePathsFor(resources, options);
  return repeatable(
    CommaSeparated(
      // The whitelist rides on the literal schema as the `include`
      // vocabulary, so the 400 `Middleware.schemaErrorDocument` renders for a
      // rejected path carries `meta.includablePaths` — the same set
      // `ApiError.UnsupportedIncludePath` publishes — and a caller learns the
      // legal paths without a second call. An empty set makes `include`
      // unsupported, and its rejection says so rather than "Expected
      // never".
      renamedLiterals(
        paths,
        (path) => wirePath(resources, path),
        (values) =>
          vocabularyAnnotations(
            { family: "include", values },
            "This endpoint supports no include paths.",
          ),
      ),
    ),
  );
}

/**
 * The open `?include=` list: a §7.1 path list with **no** whitelist — the
 * spelling a flat contract advertises when the legal set is enforced by the
 * handler (`Assemble.resource` / `ResourceHandlers`, which answer
 * `ApiError.UnsupportedIncludePath` with `meta.includablePaths`) rather than
 * by the schema.
 *
 * Decodes either wire spelling — the comma form (`"a,b"`) or the
 * repeated-key form (`["a", "b"]`, `UrlParams.toRecord`'s shape for a
 * repeated key) and any mix — dropping empty segments. Segments are not
 * trimmed: the spec's grammar has no whitespace, so `?include=a, b` is a 400
 * here exactly as it is through `CommaSeparated`, the codec an endpoint's
 * `include` actually uses. Encoding is the identity on the array (the
 * client always sends one, and `UrlParams` expands it to repeated keys).
 *
 * Prefer {@link Include} where the endpoint's legal set is known at
 * schema-build time: it rejects an unknown path with the same
 * `meta.includablePaths` at decode, before any handler runs.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Query } from "@thomasfosterau/effect-jsonapi"
 *
 * const decode = Schema.decodeUnknownSync(Query.IncludeList)
 * console.log(decode("author,comments,,"), decode(["author", "comments.author"]))
 * // → [ "author", "comments" ] [ "author", "comments.author" ]
 * ```
 *
 * @since 0.16.0
 * @category models
 */
export const IncludeList: Schema.decodeTo<
  Schema.$Array<Schema.String>,
  Schema.Union<readonly [Schema.String, Schema.$Array<Schema.String>]>
> = Schema.Union([Schema.String, Schema.Array(Schema.String)]).pipe(
  Schema.decodeTo(
    Schema.Array(Schema.String),
    SchemaTransformation.transform<ReadonlyArray<string>, string | ReadonlyArray<string>>({
      decode: (value) =>
        (Predicate.isString(value) ? [value] : value).flatMap((occurrence) =>
          occurrence.split(",").filter((path) => path !== ""),
        ),
      encode: (value) => value,
    }),
  ),
);

/**
 * The decoded {@link IncludeList}: the §7.1 path list.
 *
 * @since 0.16.0
 * @category models
 */
export type IncludeList = typeof IncludeList.Type;

/**
 * The `include` field a flat query struct spreads in to advertise the open
 * `?include=` parameter: `{ include: Schema.optionalKey(Query.IncludeList) }`.
 *
 * @since 0.16.0
 * @category models
 */
export const includeListField = {
  include: Schema.optionalKey(IncludeList),
} as const;

/**
 * The struct shape {@link flatList} accepts: a flat list input carrying the
 * `offset` / `limit` page cursor, whatever else it also carries.
 *
 * @since 0.16.0
 * @category models
 */
export interface FlatListStruct extends Schema.Struct<Schema.Struct.Fields> {
  readonly fields: {
    readonly offset: Schema.Top;
    readonly limit: Schema.Top;
    readonly [key: string]: Schema.Top;
  };
}

/**
 * Options of {@link flatList}.
 *
 * @since 0.16.0
 * @category models
 */
export interface FlatListOptions<S extends FlatListStruct> {
  /**
   * Fields of the struct whose **wire** key moves into the JSON:API
   * `filter[…]` family, the way the page cursor's moves into `page[…]`:
   * `filters: ["status"]` advertises `?filter[status]=` and decodes it back to
   * a flat `status`. Fields not named stay under their flat key.
   */
  readonly filters?: ReadonlyArray<Extract<keyof S["fields"], string>>;
  /**
   * Whether to add the open `?include=` parameter ({@link includeListField}).
   * Defaults to `true`.
   */
  readonly include?: boolean;
}

/**
 * The schema {@link flatList} returns: the flat struct plus the `include`
 * field, page-cursor and filter keys bracketed on the wire.
 *
 * @since 0.16.0
 * @category models
 */
export type FlatList<
  S extends FlatListStruct,
  Filters extends ReadonlyArray<string>,
  IncludeField extends boolean,
> = BracketedKeys<
  Schema.Struct<S["fields"] & (IncludeField extends false ? NoMembers : typeof includeListField)>,
  { readonly offset: "page[offset]"; readonly limit: "page[limit]" } & {
    readonly [K in Filters[number]]: `filter[${K}]`;
  }
>;

/**
 * A list endpoint's wire query from a **flat** list input — the struct the
 * rest of an application consumes directly (`{ limit, offset, status }`):
 * the open `?include=` parameter added ({@link includeListField}), the page
 * cursor re-keyed to `page[offset]` / `page[limit]` and each named filter to
 * `filter[<field>]`. The decoded shape is the flat input, unchanged, so the
 * operation consuming it never sees the difference.
 *
 * The `include` field is added *before* the keys are bracketed: a bracketed
 * schema is a key-rename wrapper rather than a struct, so a field added after
 * it has nowhere to go. The result is a `Query.FlatQuerySchema`, so
 * {@link canonicalPairs} applies to it directly — which is how a collection's
 * pagination links come to carry every parameter the request did.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Query } from "@thomasfosterau/effect-jsonapi"
 * import { FlatQuery } from "@thomasfosterau/effect-jsonapi/skeleton"
 *
 * const ListArticles = Schema.Struct({
 *   ...FlatQuery.pagination({ maxLimit: 100 }),
 *   status: Schema.optionalKey(Schema.String)
 * })
 * const wire = Query.flatList(ListArticles, { filters: ["status"] })
 *
 * console.log(Schema.decodeUnknownSync(wire)({
 *   "page[limit]": 5, "filter[status]": "open", include: "author"
 * }))
 * // → { offset: 0, limit: 5, status: "open", include: [ "author" ] }
 * console.log(Query.canonicalPairs(wire)({ offset: 0, limit: 5, status: "open", include: ["author"] }))
 * // → [ [ "include", "author" ], [ "filter[status]", "open" ], [ "page[offset]", "0" ], [ "page[limit]", "5" ] ]
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export function flatList<
  S extends FlatListStruct,
  const Filters extends ReadonlyArray<Extract<keyof S["fields"], string>> = readonly [],
  const IncludeField extends boolean = true,
>(
  list: S,
  options?: FlatListOptions<S> & {
    readonly filters?: Filters;
    readonly include?: IncludeField;
  },
): FlatList<S, Filters, IncludeField>;
// Erased: `bracketKeys` checks each key against a struct type that is generic
// in the overload, whose `FlatList` restates the result.
export function flatList(
  list: FlatListStruct,
  options?: FlatListOptions<FlatListStruct> & {
    readonly filters?: ReadonlyArray<string>;
    readonly include?: boolean;
  },
): Schema.Top {
  const filters = options?.filters ?? [];
  const withInclude: Schema.Struct<Schema.Struct.Fields> =
    options?.include === false
      ? Schema.Struct(list.fields)
      : Schema.Struct({ ...list.fields, ...includeListField });
  return withInclude.pipe(bracketKeys("page", ["offset", "limit"]), bracketKeys("filter", filters));
}

/**
 * One requested `include` path, already split on `.` into its segments — the
 * parse {@link validateIncludePaths} performs once, so a caller walking the
 * relationship graph (a resolver) doesn't re-tokenise a path it already
 * validated.
 *
 * @since 0.15.0
 * @category models
 */
export interface IncludePathSegments {
  /** The path as requested, e.g. `"comments.author"`. */
  readonly path: string;
  /** The path split on `.`, e.g. `["comments", "author"]`. */
  readonly segments: ReadonlyArray<string>;
}

/**
 * Options for {@link validateIncludePaths}: the paths actually supported, and
 * the maximum number of hops a path may have.
 *
 * @since 0.15.0
 * @category models
 */
export interface ValidateIncludePathsOptions {
  /** The whole set of supported paths, matched against the full dotted path. */
  readonly includable: ReadonlyArray<string>;
  /** The maximum number of `.`-separated hops a path may have. */
  readonly maxDepth: number;
}

/**
 * Validates requested `include` paths against a runtime whitelist and depth
 * cap, failing with {@link ApiError.UnsupportedIncludeDepth} or
 * {@link ApiError.UnsupportedIncludePath}.
 *
 * Depth is checked before membership: an over-deep path fails with
 * `UnsupportedIncludeDepth` even when it also isn't in `includable`, since
 * depth and membership answer different questions — a caller that asked for
 * one legal hop too many needs to be told about the cap, not told its path
 * doesn't exist. Membership is matched against the whole dotted path, not
 * just its first segment, so `"comments.author"` is only legal when the
 * *whole* path is includable, not merely `"comments"`.
 *
 * Unlike {@link Include} — a closed `Schema.Literals` derived once, at
 * schema-build time, from a resource's relationship graph — this validates a
 * *runtime* list of requested paths against a runtime whitelist, for a
 * resolver that walks arbitrary requested paths rather than a fixed schema.
 * It returns each path's already-split segments so that walk doesn't
 * re-tokenise a path it just validated.
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { Query } from "@thomasfosterau/effect-jsonapi"
 *
 * const validated = Query.validateIncludePaths(["author", "comments.author"], {
 *   includable: ["author", "comments", "comments.author"],
 *   maxDepth: 2
 * }).pipe(Effect.runSync)
 * // → [
 * //     { path: "author", segments: ["author"] },
 * //     { path: "comments.author", segments: ["comments", "author"] }
 * //   ]
 *
 * // an over-deep path fails with UnsupportedIncludeDepth even though it also
 * // isn't in `includable` — depth is checked first
 * const rejected = Query.validateIncludePaths(["comments.author.employer"], {
 *   includable: ["author", "comments"],
 *   maxDepth: 2
 * }).pipe(Effect.flip, Effect.runSync)
 * // → UnsupportedIncludeDepth({
 * //     path: "comments.author.employer",
 * //     maxDepth: 2,
 * //     includablePaths: ["author", "comments"]
 * //   })
 * ```
 *
 * @since 0.15.0
 * @category combinators
 */
export const validateIncludePaths = (
  requested: ReadonlyArray<string>,
  options: ValidateIncludePathsOptions,
): Effect.Effect<
  ReadonlyArray<IncludePathSegments>,
  ApiError.UnsupportedIncludeDepth | ApiError.UnsupportedIncludePath
> =>
  Effect.forEach(
    requested,
    (
      path,
    ): Effect.Effect<
      IncludePathSegments,
      ApiError.UnsupportedIncludeDepth | ApiError.UnsupportedIncludePath
    > => {
      const segments = path.split(".");
      if (segments.length > options.maxDepth) {
        return Effect.fail(
          new ApiError.UnsupportedIncludeDepth({
            path,
            maxDepth: options.maxDepth,
            includablePaths: options.includable,
          }),
        );
      }
      if (!options.includable.includes(path)) {
        return Effect.fail(
          new ApiError.UnsupportedIncludePath({ path, includablePaths: options.includable }),
        );
      }
      return Effect.succeed({ path, segments });
    },
    // Sequential: the first unsupported path is the one the error reports.
    { concurrency: 1 },
  );

/**
 * The decoded sparse-fieldset schema for one resource type: a comma-separated
 * list of field names — attributes and relationships, which JSON:API 1.1
 * counts as fields alike (§Resource Object Fields) — validated against
 * the closed set of the resource's fields.
 * Accepts both the comma form and the repeated-key spelling (`["title",
 * "body"]`), and any mix of the two.
 *
 * @since 0.1.0
 * @category models
 */
export interface Fieldset<Field extends string> extends Schema.decodeTo<
  CommaSeparated<Schema.Literals<ReadonlyArray<Field>>>,
  Repeatable
> {}

/**
 * Creates the sparse-fieldset schema for one resource type.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Query, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", { attributes: { name: Schema.String } })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * const fieldset = Query.Fieldset(Article)
 * Schema.decodeUnknownSync(fieldset)("title,body")
 * // → ["title", "body"]
 *
 * // a relationship is a field too (§Sparse Fieldsets)
 * Schema.decodeUnknownSync(fieldset)("title,author")
 * // → ["title", "author"]
 *
 * // the repeated-key spelling (`?fields[articles]=title&fields[articles]=body`,
 * // which `UrlParams.toRecord` surfaces as an array) decodes to the same set
 * Schema.decodeUnknownSync(fieldset)(["title", "body"])
 * // → ["title", "body"]
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const Fieldset = <Res extends Any>(resource: Res): Fieldset<FieldKeys<Res>> =>
  fieldsetOf(resource.type, fieldKeys(resource), wireNamer([resource]));

// The fieldset schema of the wire type `type` over the vocabulary `fields`.
// `Query.schema` builds one per wire type from the fields of every
// definition sharing it; `Fieldset` from one definition's.
const fieldsetOf = <Field extends string>(
  type: string,
  fields: ReadonlyArray<Field>,
  toWire: (field: string) => string,
): Fieldset<Field> =>
  repeatable(
    CommaSeparated(
      // The fieldset's fields ride on the literal schema as the `fields`
      // vocabulary of this resource type, so `Middleware`'s support check
      // treats a `fields[TYPE]` whose type has no field to select as
      // unsupported, that type alone. Its rejection says so rather
      // than "Expected never".
      renamedLiterals(fields, toWire, (values) =>
        vocabularyAnnotations(
          { family: "fields", type, values },
          `This endpoint supports no sparse fieldset for type "${type}".`,
        ),
      ),
    ),
  );

/**
 * The decoded `sort` schema: a list of `{ field, direction }` terms. Accepts
 * both the comma form and the repeated-key spelling (`["-createdAt",
 * "title"]`), and any mix of the two.
 *
 * @since 0.1.0
 * @category models
 */
export interface Sort<Field extends string> extends Schema.decodeTo<SortCodec<Field>, Repeatable> {}

/**
 * Creates the `sort` schema for a set of sortable fields.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Query } from "@thomasfosterau/effect-jsonapi"
 *
 * const sort = Query.Sort(["createdAt", "title"])
 * Schema.decodeUnknownSync(sort)("-createdAt,title")
 * // → [{ field: "createdAt", direction: "desc" },
 * //    { field: "title", direction: "asc" }]
 *
 * // the repeated-key spelling (`?sort=-createdAt&sort=title`) decodes to the same list
 * Schema.decodeUnknownSync(sort)(["-createdAt", "title"])
 * // → [{ field: "createdAt", direction: "desc" },
 * //    { field: "title", direction: "asc" }]
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const Sort = <const Field extends string>(fields: ReadonlyArray<Field>): Sort<Field> =>
  repeatable(SortCodec(fields));

// ---------------------------------------------------------------------------
// The filter codec
// ---------------------------------------------------------------------------

/**
 * The JSON:API profile URI of the filter grammar — `Filter.PROFILE_URI`,
 * re-exported for the query module's consumers. Advertise it on responses
 * from endpoints declared with `filter: true`:
 * `Content-Type: application/vnd.api+json; profile="…"`.
 *
 * @since 0.13.0
 * @category constants
 */
export const FILTER_PROFILE_URI: typeof PROFILE_URI = PROFILE_URI;

/**
 * The field vocabulary of a resource's filter AST: each key
 * `Resource.filterable` declares, to its decoded literal type (the attribute's
 * `Type`, or the related resource's id for a to-one relationship).
 *
 * @since 0.13.0
 * @category type-level
 */
export type FilterFields<Res extends Any> = {
  readonly [K in FilterableKeys<Res>]: Filterable<Res>[K] extends {
    readonly literal: { readonly Type: infer Literal };
  }
    ? Literal
    : never;
};

/**
 * The decoded `filter` of a resource: `Filter.Ast` with `field` narrowed to
 * the declared filterable names and each literal to its field's type.
 *
 * @since 0.13.0
 * @category type-level
 */
export type FilterAst<Res extends Any> = Ast<
  FilterFields<Res>,
  FilterTextFields<Res>,
  FilterCustomNodes<Res>
>;

/**
 * The `Filter.Custom` nodes a resource's {@link FilterAst} admits: one per
 * custom operator a filterable key declares, over that key's literal type.
 *
 * @since 0.24.0
 * @category type-level
 */
export type FilterCustomNodes<Res extends Any> = {
  [K in FilterableKeys<Res>]: CustomNodes<K, FilterCustomOperators<Res, K>, FilterFields<Res>[K]>;
}[FilterableKeys<Res>];

/**
 * The filterable keys of a resource that declare a text operator
 * (`Filter.TextOperator`): the fields a `Filter.Text` node of its
 * {@link FilterAst} may test.
 *
 * @since 0.24.0
 * @category type-level
 */
export type FilterTextFields<Res extends Any> = {
  [K in FilterableKeys<Res>]: [Extract<FilterOperators<Res, K>, TextOperator>] extends [never]
    ? never
    : K;
}[FilterableKeys<Res>];

/**
 * The schema of a decoded {@link FilterAst} as it sits in a query's nested
 * shape (the `filter` key of `Query.schema(Res, { filter: true })`): the tree
 * is already decoded, so both sides are the AST.
 *
 * @since 0.13.0
 * @category models
 */
export interface FilterAstSchema<Res extends Any> extends Schema.Codec<
  FilterAst<Res>,
  FilterAst<Res>
> {}

/**
 * The `filter[...]` codec of a resource: the flat record of `filter[...]`
 * keys (string values) on the wire, one {@link FilterAst} root node decoded.
 *
 * @since 0.13.0
 * @category models
 */
export interface Filter<Res extends Any> extends Schema.Codec<
  FilterAst<Res>,
  { readonly [key: string]: string }
> {}

/**
 * The wire value of one `filter` family key: a string, or — from a repeated
 * key — an array of strings, which the codec then rejects (only `include` is
 * repeatable). Kept open at this level so the rejection names the key. The
 * schema type of {@link FilterWireValue}.
 *
 * Before 0.20.0 this was the type named `FilterWireValue`; `FilterWireValue`
 * now names the decoded value, `typeof FilterWireValue.Type`.
 *
 * @since 0.20.0
 * @category models
 */
export interface FilterWireValueSchema extends Schema.Union<
  readonly [Schema.String, Schema.$Array<Schema.String>]
> {}

/**
 * The runtime {@link FilterWireValueSchema} schema.
 *
 * @since 0.13.0
 * @category schemas
 */
export const FilterWireValue: FilterWireValueSchema = Schema.Union([
  Schema.String,
  Schema.Array(Schema.String),
]);

/**
 * The decoded wire value of one `filter` family key: a string, or an array of
 * strings.
 *
 * @since 0.20.0
 * @category models
 */
export type FilterWireValue = typeof FilterWireValue.Type;

const isFilterWireValue = Schema.is(FilterWireValue);

// Every key starting `filter[` — well formed or not, so a malformed key
// (`filter[status]x`) reaches the grammar and is rejected, never silently
// dropped as an excess property. The bare `filter` key is a flat struct field
// of its own for the same reason.
const FilterKey = Schema.TemplateLiteral(["filter[", Schema.String]);

/**
 * The wire side of the filter family when `filter: true` is on: every key
 * starting `filter[`, valued by a {@link FilterWireValue}. The index-signature
 * rest of the flat query struct; the keys cannot be enumerated because the
 * grammar admits any group-form id, and they are deliberately not required to
 * be well formed, so that a malformed one is a 400 naming it rather than an
 * ignored excess property.
 *
 * The schema type of {@link FilterRest}.
 *
 * Before 0.20.0 this was the type named `FilterRest`; `FilterRest` now names
 * the decoded record, `typeof FilterRest.Type`.
 *
 * @since 0.20.0
 * @category models
 */
export interface FilterRestSchema extends Schema.$Record<typeof FilterKey, FilterWireValueSchema> {}

/**
 * The runtime {@link FilterRestSchema} record schema.
 *
 * @since 0.13.0
 * @category schemas
 */
export const FilterRest: FilterRestSchema = Schema.Record(FilterKey, FilterWireValue);

/**
 * The decoded wire side of the filter family: every `filter[…]` key, valued by
 * a {@link FilterWireValue}.
 *
 * @since 0.20.0
 * @category models
 */
export type FilterRest = typeof FilterRest.Type;

const isFilterNode = Schema.is(AstSchema);

// One issue per offending key, or a `Composite` of them when several keys fail.
const filterIssues = (
  ast: SchemaAST.AST,
  input: Record.ReadonlyRecord<string, unknown>,
  issues: Array.NonEmptyReadonlyArray<SchemaIssue.Issue>,
  options: SchemaAST.ParseOptions,
): SchemaIssue.Issue =>
  issues.length === 1 ? issues[0] : new SchemaIssue.Composite(ast, issues, input, options);

// The wire spelling of a member of `resources`, or of a dotted path through
// their relationships (`Resource.memberNames`, segment by segment), and back.
interface Naming {
  readonly toWire: (key: string) => string;
  readonly toKey: (wire: string) => string;
}

const naming = (resources: ReadonlyArray<Any>): Naming => ({
  toWire: (key) => wirePath(resources, key),
  toKey: (wire) => keyPath(resources, wire),
});

const wireNamer = (resources: ReadonlyArray<Any>): ((key: string) => string) =>
  naming(resources).toWire;

// A filter declaration keyed by its fields' wire names, which the grammar
// reads and writes; the tree it decodes is renamed back to the keys.
const wireFields = (fields: FieldCodecs, toWire: (key: string) => string): FieldCodecs =>
  Record.mapKeys(fields, toWire);

// A dialect's rejection as the schema issue the error middleware reads: a
// pointer at the offending key, or the whole family when it names none.
const dialectIssue = (issue: DialectIssue): SchemaIssue.Issue => {
  const invalid = new SchemaIssue.InvalidValue({ message: issue.message }, issue.actual);
  return issue.key === undefined ? invalid : new SchemaIssue.Pointer([issue.key], invalid);
};

// Decodes a record of `filter` family keys to a normal-form tree through
// `dialect`, over the wire names of `fields` (see `wireFields`), naming the
// fields by their keys.
const decodeFilterRecord = (
  fields: FieldCodecs,
  names: Naming,
  dialect: Dialect,
  ast: SchemaAST.AST,
  input: { readonly [key: string]: string | ReadonlyArray<string> },
  options: SchemaAST.ParseOptions,
): Effect.Effect<Node, SchemaIssue.Issue> => {
  const decoded = dialect.decode(input, dialectContext(fields));
  if (Result.isFailure(decoded))
    return Effect.fail(filterIssues(ast, input, Array.map(decoded.failure, dialectIssue), options));
  return Effect.fromResult(
    Result.try({
      try: () =>
        renameFields(
          prepare(decoded.success, literalEncoder(fields), operatorCheck(fields), listCheck(fields))
            .node,
          names.toKey,
        ),
      catch: (error) => new SchemaIssue.InvalidValue({ message: messageOf(error) }, input, options),
    }),
  );
};

// Encodes a tree (normalising it first, and checking every field and operator
// against the declaration) to its canonical `filter` family pairs in `dialect`.
const encodeFilterNode = (
  fields: FieldCodecs,
  names: Naming,
  dialect: Dialect,
  node: Node,
  options: SchemaAST.ParseOptions,
): Effect.Effect<Record<string, string>, SchemaIssue.Issue> =>
  Effect.fromResult(
    Result.try({
      try: () => ({
        ...dialect.encode(
          toWire(
            prepare(
              renameFields(node, names.toWire),
              literalEncoder(fields),
              operatorCheck(fields),
              listCheck(fields),
            ),
          ),
        ),
      }),
      catch: (error) => new SchemaIssue.InvalidValue({ message: messageOf(error) }, node, options),
    }),
  );

const messageOf = (cause: unknown): string =>
  Predicate.isError(cause) ? cause.message : String(cause);

/**
 * Creates the `filter` codec for one resource: the filter grammar
 * over the resource's declaration
 * (`Resource.filterable`), between the flat record of `filter[...]` keys on
 * the wire and one decoded, normal-form AST root.
 *
 * Decoding accepts both spellings — the shorthand (`filter[f]=v` is `eq`,
 * `filter[f]=a,b` is `in`, `filter[f][gt]=v` any operator) and the Drupal-style
 * group form (`filter[<id>][group][conjunction]=OR`,
 * `filter[<id>][condition][path]=…`) for `OR`, `NOT`, nesting and repeated
 * `(field, operator)` pairs — validating each field against the declared set,
 * each operator against the field's declared operators, and each literal
 * through the field's literal codec. Every rejection is one issue whose path
 * is the offending flat key, so the schema-error middleware answers with
 * `source.parameter` set to it. Encoding always emits the canonical form
 * (§3): shorthand when it round-trips, the group form with pre-order ids
 * otherwise; the returned record's insertion order is the canonical order.
 *
 * The repeated-key spelling (`filter[f]=a&filter[f]=b`, which
 * `UrlParams.toRecord` surfaces as an array) is accepted wherever the comma
 * form is: `filter[f]`, `filter[f][op]`, and a group form condition's
 * `[value]` member — decoding identically to the comma form, and rejected the
 * same way when the field has no list operator declared. Everywhere else — a
 * group's `[conjunction]`, any `[memberOf]`, a condition's `[path]` /
 * `[operator]` — a repeated key is a 400.
 *
 * `options.dialect` spells the same trees in another query syntax
 * (`Filter.Dialect`); the bracket grammar, `Filter.bracket`, is the default.
 *
 * The record must carry at least one `filter[...]` key — an absent `filter`
 * is `Query.schema`'s concern, not the codec's. Literal codecs are run
 * synchronously.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Query, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: {
 *     status: Resource.attribute(Schema.Literals(["open", "done"]), { filter: ["eq", "in"] }),
 *     age: Resource.attribute(Schema.Finite, { filter: true })
 *   }
 * })
 *
 * const filter = Query.Filter(Article)
 * Schema.decodeUnknownSync(filter)({ "filter[status]": "open", "filter[age][gt]": "18" })
 * // → { _tag: "And", members: [
 * //      { _tag: "Compare", op: "gt", field: "age", value: 18 },
 * //      { _tag: "Compare", op: "eq", field: "status", value: "open" } ] }
 *
 * Schema.encodeSync(filter)({ _tag: "Compare", op: "eq", field: "status", value: "done" })
 * // → { "filter[status]": "done" }
 * ```
 *
 * @since 0.13.0
 * @category constructors
 */
export function Filter<Res extends Any>(
  resource: Res,
  options?: { readonly dialect?: Dialect },
): Filter<Res>;
// Erased: the schema decodes to the filter AST over `Res`'s filterable fields,
// which `Filter` types.
export function Filter(resource: Any, options?: { readonly dialect?: Dialect }): Schema.Top {
  const dialect = options?.dialect ?? bracket;
  const names = naming([resource]);
  const fields = wireFields(filterable(resource), names.toWire);
  const from = Schema.Record(Schema.String, FilterWireValue);
  return from.pipe(
    Schema.decodeTo(
      AstSchema,
      SchemaTransformation.transformEffect<
        Node,
        { readonly [key: string]: string | ReadonlyArray<string> }
      >({
        decode: (record, parseOptions) =>
          decodeFilterRecord(fields, names, dialect, from.ast, record, parseOptions),
        encode: (node, parseOptions) =>
          encodeFilterNode(fields, names, dialect, node, parseOptions),
      }),
    ),
  );
}

// ---------------------------------------------------------------------------
// The combined query schema
// ---------------------------------------------------------------------------

/**
 * The `filter` option of a query configuration: `true` turns on the filter
 * grammar over the resource's declaration (decoding to a {@link FilterAst});
 * a `Schema.Struct.Fields` map is the open per-key escape hatch (each key
 * becomes `filter[<key>]`, its schema decoding from a string); `false` or
 * absent is off.
 *
 * @since 0.13.0
 * @category models
 */
export type FilterOption = boolean | Schema.Struct.Fields | Dialect;

/**
 * The object form of a query's {@link WithCountOption}.
 *
 * @since 0.34.0
 * @category models
 */
export interface WithCountOptions<Res extends Any> {
  /** The relationships the parameter admits. Defaults to every `countable` one. */
  readonly relationships?: ReadonlyArray<CountableKeys<Res>>;
  /**
   * The parameter's name. Defaults to `withCount`. JSON:API reserves names
   * of only `a`-`z` for itself, so it must contain some other character, and
   * no bracket.
   */
  readonly parameter?: string;
}

/**
 * The `withCount` option of a query configuration: `true` for every
 * relationship declared `countable`, an allow-list of them, or a
 * {@link WithCountOptions} object. `false` or absent is off.
 *
 * @since 0.34.0
 * @category models
 */
export type WithCountOption<Res extends Any> =
  | boolean
  | ReadonlyArray<CountableKeys<Res>>
  | WithCountOptions<Res>;

/**
 * The decoded `?withCount=` schema: a comma-separated list of relationship
 * names, validated against the closed set the endpoint counts. Accepts the
 * repeated-key spelling as well, as {@link Include} does.
 *
 * @since 0.34.0
 * @category models
 */
export interface WithCount<Name extends string> extends Schema.decodeTo<
  CommaSeparated<Schema.Literals<ReadonlyArray<Name>>>,
  Repeatable
> {}

/**
 * Query feature configuration for an endpoint.
 *
 * @since 0.1.0
 * @category models
 */
export interface Options<Res extends Any> {
  /**
   * Enable `?include=` — compound document inclusion. `true` legalises the
   * resource's whole relationship graph to a depth of 2; an
   * {@link IncludeOptions} object constrains that to an explicit `paths`
   * allow-list and/or a `depth` bound; an `Include.Surface` legalises exactly
   * a declared surface (and derives the matching `included` union). Paths are
   * validated against the result as *whole* dotted paths, so `comments`
   * being legal does not make `comments.editor` legal; unknown paths produce
   * a 400.
   *
   * Both wire spellings are accepted — `?include=a,b` and `?include=a&include=b`
   * — and decode to the same set.
   */
  readonly include?: IncludeOption<Res>;
  /**
   * Enable `?fields[TYPE]=` — sparse fieldsets for every type the response
   * can carry, and no other: this resource; its non-`paginated` direct
   * relationship targets, which a server MAY include by default, unless
   * `include` is a declared `Include.Surface`; and, when `include` is on,
   * every type a legal include path reaches (`include: true`'s
   * `comments.author` declares `fields[people]`). A type reachable only
   * through a `paginated` relationship is never in `included`, so it has
   * none. Unknown field names produce a 400.
   *
   * Both wire spellings are accepted per type — `?fields[articles]=a,b` and
   * `?fields[articles]=a&fields[articles]=b` — and decode to the same set.
   *
   * Pass an array of wire types instead of `true` to declare `fields[TYPE]`
   * for those of them alone (an allow-list, as `sort` takes one): a
   * relationship endpoint's query is built over the parent resource but its
   * resource objects are only the `included` members, so it declares the
   * types its include paths reach and not the parent's own. A type
   * the derivation above does not reach is a programmer error, and throws;
   * an empty array declares none, as `false` does.
   *
   * A fieldset names attributes and relationships alike, which JSON:API 1.1
   * counts as fields together (§Resource Object Fields):
   * `?fields[articles]=title,author` keeps the `author` relationship and
   * drops every other one.
   *
   * Under the `SchemaErrors` middleware, a `fields[TYPE]` for any other type,
   * or for a type whose resource has no field, is a 400 naming it, as is
   * every `fields[TYPE]` on an endpoint without this option.
   */
  readonly fields?: boolean | ReadonlyArray<string>;
  /**
   * Enable `?sort=` — `true` allows sorting on every attribute; pass an array
   * of attribute names to restrict the sortable set. Unknown fields produce a 400.
   *
   * Both wire spellings are accepted — `?sort=-createdAt,title` and
   * `?sort=-createdAt&sort=title` — and decode to the same list.
   */
  readonly sort?: boolean | ReadonlyArray<SortKeys<Res>>;
  /**
   * Enable `?page[*]=` pagination. Pass a `Pagination.Strategy`, one of the
   * {@link Page} field maps or custom `Schema.Struct.Fields` (each key becomes
   * `page[<key>]`). Under the `SchemaErrors` middleware, `?page[…]=` on an
   * endpoint without it, or with no key (`{}`), is a 400 naming it.
   */
  readonly page?: PageOption;
  /**
   * Enable `?filter[*]=` filtering. `true` turns on the filter grammar
   * over the resource's declared filterable fields
   * — `filter[f]=v` is `eq`, `filter[f]=a,b` is `in`, `filter[f][gt]=v` any
   * operator, plus the group form for `OR` / `NOT` / nesting — decoding to a
   * {@link FilterAst}; unknown fields, undeclared operators and bad literals
   * produce a 400 naming the key. A single resource only: a heterogeneous
   * endpoint must use the map form.
   *
   * A `Filter.Dialect` turns on the same grammar over the declaration, spelled
   * in that dialect's query syntax instead of the bracket form.
   *
   * A `Schema.Struct.Fields` map is the open per-key escape hatch for flags
   * JSON:API has no family for: each key becomes `filter[<key>]` and its
   * schema must decode from a string.
   *
   * Under the `SchemaErrors` middleware, `?filter[…]=` on an endpoint
   * without it — or with `true` over a resource with no filterable field, or
   * an empty map — is a 400 naming it.
   */
  readonly filter?: FilterOption;
  /**
   * Enable `?withCount=`: a list of to-many relationships whose sizes the
   * response's primary resources carry, each in its relationship object's
   * `meta`. `true` admits every relationship declared `countable`
   * (`Relationship.many` / `paginated`), an array those of them it names; a
   * {@link WithCountOptions} object can also rename the parameter. Any other
   * name is a 400 whose `meta.countableRelationships` lists the ones to
   * choose from.
   *
   * The decoded query carries the relationship names under the parameter's
   * name (`query.withCount`).
   *
   * @since 0.34.0
   */
  readonly withCount?: WithCountOption<Res>;
  /**
   * Implementation-specific query parameters beside the specification's
   * families: each key is a bare parameter name (`includeDeleted`,
   * `x-trace`) and its schema must decode from a string, as a `page` or
   * `filter` member's does. Declared on both sides of the flat / nested
   * transformation, so the handler receives the decoded value and the
   * reserved-parameter check sees the name as declared.
   *
   * A key with a bracket, or one naming a specification family (`include`,
   * `fields`, `sort`, `page`, `filter`), is a programmer error and throws.
   * {@link extend} adds parameters to a query schema already built.
   *
   * @since 0.23.0
   */
  readonly parameters?: Schema.Struct.Fields;
}

/**
 * Resource definitions whose sparse fieldsets appear in `?fields[TYPE]=`:
 * every type the endpoint's response can carry, and no other.
 *
 * - The resource(s) themselves.
 * - Their non-`paginated` direct relationship targets, the default
 *   `included` union a server MAY include by default — unless the
 *   endpoint's `include` option `I` is a declared `Include.Surface`, whose
 *   own `included` union replaces that default.
 * - When `I` turns `include` on, every resource a legal include path
 *   reaches: the leaf of each path and every resource on the way to it
 *   (`comments.author` reaches `comments` and `people`). The walk is the
 *   include paths', so it is bounded as they are: two hops under
 *   `include: true`, the `depth` an {@link IncludeOptions} names, or the
 *   exact `paths` of an allow-list or a declared `Include.Surface`.
 * - Every `Resource.family` among those is replaced by its members (and a
 *   member that is itself a family by its own members, in turn): a family's
 *   `type` is its name, never a wire type, so the resource objects a
 *   response carries for it are its members', each under its own type. A
 *   relationship targeting a family over `editors` and `reviewers` declares
 *   `fields[editors]` and `fields[reviewers]`, and not `fields[<family
 *   name>]`, which is a 400 like any undeclared type. A real resource
 *   whose type is the family's name (the base of a base-anchored family,
 *   reached in its own right) is still declared as itself.
 *
 * A type reachable only through a `paginated` relationship is never declared:
 * such a relationship is never an include path, so its target never appears
 * in `included`.
 *
 * Distributes over unions of resource definitions, and over a widened `I`:
 * under `include: boolean` (or a surface-or-`true` union) it is what either
 * value declares, since the endpoint built from that value may have turned
 * `include` on.
 *
 * @since 0.1.0 (`I` and family members since 0.17.0)
 * @category type-level
 */
export type FieldsetResources<Res extends Any, I = false> = ExpandFamilies<
  Res | (I extends unknown ? IncludedResources<Res, I> : never)
>;

/**
 * The wire types a query's `fields` option declares `fields[TYPE]` for:
 * every {@link FieldsetResources} type under `fields: true`, those an
 * allow-list names under an array (`fields: ["comments", "people"]`), and
 * none otherwise — `false`, absent or a widened `boolean`.
 *
 * @since 0.18.0
 * @category type-level
 */
export type FieldsetTypesOf<Res extends Any, O extends Options<Res>> = [O["fields"]] extends [true]
  ? FieldsetResources<Res, O["include"]>["type"]
  : O["fields"] extends ReadonlyArray<infer T>
    ? Extract<FieldsetResources<Res, O["include"]>["type"], T>
    : never;

// The nested `fields` member of a query declaring `fields[TYPE]` for `Types`:
// one optional fieldset per type, its vocabulary the fields (attributes and
// relationships) of every definition sharing that wire type; no
// member when `Types` is empty.
type NestedFieldsets<Res extends Any, I, Types extends string> = [Types] extends [never]
  ? NoMembers
  : {
      readonly fields: Schema.optionalKey<
        Schema.Struct<{
          readonly [TypeName in Types]: Schema.optionalKey<
            Fieldset<FieldKeys<Extract<FieldsetResources<Res, I>, { type: TypeName }>>>
          >;
        }>
      >;
    };

// A query's `page` / `filter` option, with `never` (the option omitted) read
// as `false`, off: a bare `never` would pass every test below
// (`[never] extends [true]`, `never extends Schema.Struct.Fields`).
type PageOf<O extends { readonly page?: unknown }> = [O["page"]] extends [never]
  ? false
  : PageFieldsOf<O["page"]>;
type FilterOf<O extends { readonly filter?: unknown }> = [O["filter"]] extends [never]
  ? false
  : O["filter"] extends Dialect
    ? true
    : O["filter"];
// A query's implementation-specific `parameters`, none when omitted.
type ParametersOf<O extends { readonly parameters?: unknown }> = [O["parameters"]] extends [never]
  ? NoMembers
  : O["parameters"] extends Schema.Struct.Fields
    ? O["parameters"]
    : NoMembers;

// The relationships a query's `withCount` admits.
type CountNames<Res extends Any, W> =
  W extends ReadonlyArray<infer Name>
    ? Extract<CountableKeys<Res>, Name>
    : W extends { readonly relationships: ReadonlyArray<infer Name> }
      ? Extract<CountableKeys<Res>, Name>
      : CountableKeys<Res>;

// The name of a query's count parameter; `never`, so no member, when it has
// none (`withCount` is `false`, absent or a widened `boolean`).
type CountParameterOf<O extends { readonly withCount?: unknown }> = [O["withCount"]] extends [
  true | ReadonlyArray<unknown>,
]
  ? [O["withCount"]] extends [never]
    ? never
    : "withCount"
  : O["withCount"] extends { readonly parameter: infer Name extends string }
    ? Name
    : [O["withCount"]] extends [WithCountOptions<Any>]
      ? "withCount"
      : never;

/**
 * The nested (decoded) struct fields of a query schema.
 *
 * @since 0.1.0
 * @category type-level
 */
export type NestedFields<Res extends Any, O extends Options<Res>> = Types.Simplify<
  (IncludeEnabled<O["include"]> extends true
    ? { readonly include: Schema.optionalKey<Include<Res, IncludePathsOf<Res, O["include"]>>> }
    : NoMembers) &
    NestedFieldsets<Res, O["include"], FieldsetTypesOf<Res, O>> &
    (O["sort"] extends true
      ? { readonly sort: Schema.optionalKey<Sort<AttributeKeys<Res>>> }
      : O["sort"] extends ReadonlyArray<string>
        ? { readonly sort: Schema.optionalKey<Sort<O["sort"][number]>> }
        : NoMembers) &
    (PageOf<O> extends Schema.Struct.Fields
      ? { readonly page: Schema.optionalKey<Schema.Struct<PageOf<O>>> }
      : NoMembers) &
    ([FilterOf<O>] extends [true]
      ? { readonly filter: Schema.optionalKey<FilterAstSchema<Res>> }
      : FilterOf<O> extends Schema.Struct.Fields
        ? { readonly filter: Schema.optionalKey<Schema.Struct<FilterOf<O>>> }
        : NoMembers) & {
      readonly [Name in CountParameterOf<O>]: Schema.optionalKey<
        WithCount<CountNames<Res, O["withCount"]>>
      >;
    } & ParametersOf<O>
>;

/**
 * The flat (wire) struct fields of a query schema: every parameter is a
 * bracket-keyed string. The grammar's `filter[...]` keys (`filter: true`)
 * are not enumerable and live in the struct's {@link FilterRest} instead;
 * only the bare `filter` key is a field, so that it is rejected, not ignored.
 *
 * @since 0.1.0
 * @category type-level
 */
export type FlatFields<Res extends Any, O extends Options<Res>> = Types.Simplify<
  (IncludeEnabled<O["include"]> extends true
    ? { readonly include: Schema.optionalKey<Repeatable> }
    : NoMembers) & {
    readonly [
      TypeName in FieldsetTypesOf<Res, O> as `fields[${TypeName}]`
    ]: Schema.optionalKey<Repeatable>;
  } & (O["sort"] extends true | ReadonlyArray<string>
      ? { readonly sort: Schema.optionalKey<Repeatable> }
      : NoMembers) &
    (PageOf<O> extends Schema.Struct.Fields
      ? {
          readonly [
            K in keyof PageOf<O> & string as `page[${K}]`
          ]: Schema.optionalKey<Schema.String>;
        }
      : NoMembers) &
    ([FilterOf<O>] extends [true]
      ? { readonly filter: Schema.optionalKey<FilterWireValueSchema> }
      : FilterOf<O> extends Schema.Struct.Fields
        ? {
            readonly [
              K in keyof FilterOf<O> & string as `filter[${K}]`
            ]: Schema.optionalKey<Schema.String>;
          }
        : NoMembers) & {
      readonly [Name in CountParameterOf<O>]: Schema.optionalKey<Repeatable>;
    } & {
      readonly [K in keyof ParametersOf<O> & string]: Schema.optionalKey<Schema.String>;
    }
>;

// Resolves to `T` for every concrete query configuration; needed because the
// conditional intersections above can't be proven to satisfy `Struct.Fields`
// while `O` is still generic.
type AsFields<T> = T extends Schema.Struct.Fields ? T : never;

/**
 * The flat (wire) schema of a query: the bracket-keyed struct of
 * {@link FlatFields}, extended with the {@link FilterRest} index signature
 * when `filter: true` is on.
 *
 * @since 0.13.0
 * @category type-level
 */
export type FlatSchema<Res extends Any, O extends Options<Res>> = [FilterOf<O>] extends [true]
  ? Schema.StructWithRest<Schema.Struct<AsFields<FlatFields<Res, O>>>, readonly [FilterRestSchema]>
  : Schema.Struct<AsFields<FlatFields<Res, O>>>;

/**
 * The full query schema for a resource and feature set: a flat, bracket-keyed
 * string record on the wire, an ergonomic nested shape when decoded.
 *
 * @since 0.1.0
 * @category models
 */
export interface QuerySchema<Res extends Any, O extends Options<Res>> extends Schema.decodeTo<
  Schema.Struct<AsFields<NestedFields<Res, O>>>,
  FlatSchema<Res, O>
> {}

// The runtime `FieldsetTypesOf`, as the resource definitions behind each
// type: every `fieldsetResources` target under `fields: true`, those whose
// type an allow-list names under an array, none otherwise. An allow-list
// naming a type no target has is a programmer error, so it throws.
const fieldsetTargetsOf = (
  resources: ReadonlyArray<Any>,
  includable: ReadonlyArray<string>,
  fields: Options<Any>["fields"],
  include?: IncludeArgument,
): ReadonlyArray<Any> => {
  if (fields === undefined || fields === false) return [];
  const targets = fieldsetResources(resources, includable, include);
  if (fields === true) return targets;
  const unknown = fields.filter((type) => !targets.some((target) => target.type === type));
  if (Array.isReadonlyArrayNonEmpty(unknown)) {
    throw declarationError(
      `Query.schema: \`fields\` names ${unknown.map((type) => `"${type}"`).join(", ")}, ` +
        `which the endpoint's response cannot carry; it can carry ${targets.map((target) => `"${target.type}"`).join(", ")}`,
    );
  }
  return targets.filter((target) => fields.includes(target.type));
};

// The `withCount` option's parameter name and the relationships it admits.
const countsOf = (resources: ReadonlyArray<Any>, option: WithCountOption<Any>) => {
  const { relationships, parameter = "withCount" }: ErasedWithCount = Predicate.isBoolean(option)
    ? {}
    : isNameList(option)
      ? { relationships: option }
      : option;
  if (!/[^a-z]/.test(parameter) || /[[\]]/.test(parameter)) {
    throw declarationError(
      `Query.schema: \`withCount\` can't name its parameter "${parameter}"; an implementation-specific ` +
        "parameter needs a character other than a-z, and no bracket",
    );
  }
  const countable = Array.dedupe(Array.flatMap(resources, (resource) => countableKeys(resource)));
  const unknown = Array.filter(relationships ?? [], (name) => !countable.includes(name));
  if (Array.isReadonlyArrayNonEmpty(unknown)) {
    throw declarationError(
      `Query.schema: \`withCount\` names ${unknown.map((name) => `"${name}"`).join(", ")}, ` +
        "which is not a relationship declared `countable`",
    );
  }
  return { parameter, relationships: relationships ?? countable };
};

// Declares the `withCount` option's parameter on both sides.
const addCounts = (
  { withCount = false }: Options<Any>,
  resources: ReadonlyArray<Any>,
  nestedFields: Record<string, Schema.Top>,
  flatFields: Record<string, Schema.Top>,
): void => {
  if (withCount === false) return;
  const { parameter, relationships } = countsOf(resources, withCount);
  nestedFields[parameter] = Schema.optionalKey(
    repeatable(
      CommaSeparated(
        renamedLiterals(relationships, wireNamer(resources), (values) =>
          vocabularyAnnotations(
            { family: "withCount", values },
            "This endpoint counts no relationships.",
          ),
        ),
      ),
    ),
  );
  flatFields[parameter] = Schema.optionalKey(Repeatable);
};

interface ErasedWithCount {
  readonly relationships?: ReadonlyArray<string>;
  readonly parameter?: string;
}

const isNameList = (
  option: ReadonlyArray<string> | ErasedWithCount,
): option is ReadonlyArray<string> => Array.isArray(option);

// Declares each implementation-specific parameter on both sides: decoded
// through its own schema, carried as a string on the wire.
const addParameters = (
  { parameters = {} }: { readonly parameters?: Schema.Struct.Fields },
  nestedFields: Record<string, Schema.Top>,
  flatFields: Record<string, Schema.Top>,
): void =>
  Array.forEach(Record.toEntries(parameters), ([key, field]) => {
    if (/[[\]]/.test(key) || isFamily(key) || Record.has(nestedFields, key)) {
      throw declarationError(
        `Query.schema: implementation-specific parameter "${key}" must be a bare name ` +
          "that is not one of the specification's families (include, fields, sort, page, filter)",
      );
    }
    if (!Schema.isSchema(field)) return;
    nestedFields[key] = field;
    flatFields[key] = Schema.optionalKey(Schema.String);
  });

/**
 * Builds the query schema for a resource (or, for heterogeneous endpoints,
 * several resources) and a feature set.
 *
 * The result is passed as an `HttpApiEndpoint` `query` schema; handlers
 * receive the decoded nested shape, clients provide it and it is encoded back
 * to flat query parameters.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Query, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String }
 * })
 *
 * const query = Query.schema(Article, {
 *   include: true,
 *   fields: true,
 *   sort: true,
 *   page: Query.Page.Offset,
 *   filter: { author: Schema.String }
 * })
 *
 * // handlers receive the decoded nested shape
 * Schema.decodeUnknownSync(query)({ "page[offset]": "20", "page[limit]": "10" })
 * // → { page: { offset: 20, limit: 10 } }
 *
 * // `filter: true` — the filter grammar over the resource's declaration
 * const Product = Resource.make("products", {
 *   attributes: { priceCents: Resource.attribute(Schema.Int, { filter: true }) }
 * })
 * const filtered = Query.schema(Product, { filter: true, page: Query.Page.Offset })
 * Schema.decodeUnknownSync(filtered)({ "filter[priceCents][lt]": "1000", "page[limit]": "10" })
 * // → { filter: { _tag: "Compare", op: "lt", field: "priceCents", value: 1000 }, page: { limit: 10 } }
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function schema<Res extends Any, const O extends Options<Res>>(
  resource: Res | ReadonlyArray<Res>,
  options: O,
): QuerySchema<Res, O>;
// Erased: `QuerySchema` computes the nested and flat shapes from the options
// this builds them from.
export function schema(resource: Any | ReadonlyArray<Any>, options: Options<Any>): Schema.Top {
  const resources = toResources(resource);
  const nestedFields: Record<string, Schema.Top> = {};
  const flatFields: Record<string, Schema.Top> = {};

  const include = options.include;
  // The include paths the endpoint legalises; none while `include` is off.
  let includable: ReadonlyArray<string> = [];
  const includeOptions = Predicate.isBoolean(include) ? undefined : include;
  if (include === true || includeOptions !== undefined) {
    includable = includePathsFor(resources, includeOptions);
    // The paths are computed once: `Include` takes them as an allow-list,
    // which legalises exactly the same set.
    nestedFields.include = Schema.optionalKey(
      Include<Any, { readonly paths: ReadonlyArray<string> }>(resources, { paths: includable }),
    );
    flatFields.include = Schema.optionalKey(Repeatable);
  }

  const fieldsetTargets = fieldsetTargetsOf(resources, includable, options.fields, include);
  if (Array.isReadonlyArrayNonEmpty(fieldsetTargets)) {
    // The resources, then every type their response can carry in `included`:
    // the runtime mirror of `FieldsetResources`, which the default document
    // of an endpoint declaring `fields` makes partial over — or those
    // of them an allow-list names (`FieldsetTypesOf`). Definitions
    // sharing a wire type share its `fields[TYPE]`, whose vocabulary is the
    // union of their fields — attributes and relationships — as
    // `NestedFields` types it.
    const fieldsetFields = Record.map(
      Array.groupBy(fieldsetTargets, (target) => target.type),
      (targets, type) =>
        Schema.optionalKey(
          fieldsetOf(
            type,
            Array.dedupe(targets.flatMap((target) => fieldKeys(target))),
            wireNamer(targets),
          ),
        ),
    );
    Object.assign(
      flatFields,
      Record.mapEntries(fieldsetFields, (_, type) => [
        `fields[${type}]`,
        Schema.optionalKey(Repeatable),
      ]),
    );
    nestedFields.fields = Schema.optionalKey(Schema.Struct(fieldsetFields));
  }

  if (
    options.sort === true ||
    (globalThis.Array.isArray(options.sort) && Array.isReadonlyArrayNonEmpty(options.sort))
  ) {
    const sortable: ReadonlyArray<string> =
      options.sort === true
        ? Array.dedupe(resources.flatMap((value) => attributeKeys(value)))
        : options.sort;
    nestedFields.sort = Schema.optionalKey(repeatable(SortCodec(sortable, wireNamer(resources))));
    flatFields.sort = Schema.optionalKey(Repeatable);
  }

  const pageFields = Option.map(Option.fromUndefinedOr(options.page), fieldsOf);
  if (Option.isSome(pageFields)) {
    nestedFields.page = Schema.optionalKey(Schema.Struct(pageFields.value));
    Array.forEach(Record.keys(pageFields.value), (key) => {
      flatFields[`page[${key}]`] = Schema.optionalKey(Schema.String);
    });
  }

  // The grammar's field declaration, when `filter: true` is on.
  let filterFields = Option.none<FieldCodecs>();
  const filterNames = naming(resources);
  const filterDialect = isDialect(options.filter) ? options.filter : bracket;
  if (options.filter === true || isDialect(options.filter)) {
    if (resources.length !== 1) {
      throw declarationError(
        "Query.schema: `filter: true` derives the filter grammar from one resource's declaration; " +
          "a heterogeneous endpoint (several resources) must use the per-key `filter: { … }` map instead",
      );
    }
    const only = resources[0];
    if (only === undefined)
      throw declarationError("Query.schema: `filter: true` needs exactly one resource");
    const declared = wireFields(filterable(only), filterNames.toWire);
    filterFields = Option.some(declared);
    // The grammar's filterable fields ride on the decoded tree's schema as
    // the `filter` vocabulary, so `Middleware`'s support check treats
    // `filter: true` over a resource with no filterable field as unsupported.
    // The grammar's own rejections already name the field.
    nestedFields.filter = Schema.optionalKey(
      AstSchema.annotate(
        vocabularyAnnotation({
          family: "filter",
          values: Record.keys<string, FieldCodec>(declared),
          // The grammar spells an operator in the parameter's name; a dialect
          // spells it its own way.
          ...definedMember(
            "operators",
            filterDialect === bracket
              ? Record.map(declared, ({ operators }: FieldCodec) => operators)
              : undefined,
          ),
        }),
      ),
    );
    // The bare `filter` key is malformed under the grammar; declared here so
    // it reaches the grammar's rejection rather than being dropped.
    flatFields.filter = Schema.optionalKey(FilterWireValue);
  } else if (Predicate.isObjectOrArray(options.filter)) {
    nestedFields.filter = Schema.optionalKey(Schema.Struct(options.filter));
    Array.forEach(Record.keys(options.filter), (key) => {
      flatFields[`filter[${key}]`] = Schema.optionalKey(Schema.String);
    });
  }

  addCounts(options, resources, nestedFields, flatFields);
  addParameters(options, nestedFields, flatFields);

  type Values = Record.ReadonlyRecord<string, unknown>;
  const flatStruct = Schema.Struct(flatFields);
  const flat: Schema.Codec<Values, Values, unknown, unknown> = Option.isNone(filterFields)
    ? flatStruct
    : Schema.StructWithRest(flatStruct, [FilterRest]);
  const nested = Schema.Struct(nestedFields);

  // A struct with no fields is effect's `{}`: it accepts any object and hands
  // it on *unchanged*, where a struct with fields drops the keys it doesn't
  // declare. So an endpoint whose query declares nothing would pass every
  // parameter through to the handler (typed `{}`) and into `nest`. Keeping
  // only the declared keys makes the empty case drop them too; with
  // fields it is a no-op, the struct having dropped the rest already.
  const declaredOnly = (values: Values): Values =>
    Record.filter(values, (_, key) => Record.has(flatFields, key));
  const result = flat.pipe(
    Schema.decodeTo(
      nested,
      Option.match(filterFields, {
        onNone: () =>
          SchemaTransformation.transform<Values, Values>({
            decode: (flatValues) => nest(declaredOnly(flatValues)),
            encode: (nestedValues) => declaredOnly(flatten(nestedValues)),
          }),
        // `filter[...]` keys are routed to the grammar ahead of the one-level
        // bracket reshaper, so `page[*]` / `fields[*]` are untouched.
        onSome: (fields) =>
          SchemaTransformation.transformEffect<Values, Values>({
            decode: (flatValues, parseOptions) => {
              // The flat struct has already decoded every `filter[...]` key
              // (and the bare `filter`) as a `FilterWireValue`.
              const filterKeys = Record.filter(
                flatValues,
                (value, key): value is FilterWireValue =>
                  isFilterKey(key) && isFilterWireValue(value),
              );
              const others = Record.filter(flatValues, (_, key) => !isFilterKey(key));
              const nestedValues = nest(others);
              if (Record.isEmptyRecord(filterKeys)) return Effect.succeed(nestedValues);
              return Effect.map(
                decodeFilterRecord(
                  fields,
                  filterNames,
                  filterDialect,
                  flat.ast,
                  filterKeys,
                  parseOptions,
                ),
                (filter) => ({
                  ...nestedValues,
                  filter,
                }),
              );
            },
            encode: (nestedValues, parseOptions) => {
              const { filter, ...others } = nestedValues;
              const flatValues = flatten(others);
              if (filter === undefined) return Effect.succeed(flatValues);
              if (!isFilterNode(filter)) {
                return Effect.fail(
                  new SchemaIssue.InvalidValue({ message: "Expected a filter tree" }, filter),
                );
              }
              return Effect.map(
                encodeFilterNode(fields, filterNames, filterDialect, filter, parseOptions),
                (pairs) => ({
                  ...flatValues,
                  ...pairs,
                }),
              );
            },
          }),
      }),
    ),
  );
  built.set(result, { resources, options });
  return result;
}

// What each `schema` result was built from, so `extend` can rebuild it with
// more parameters rather than wrapping its transformation.
const built = new WeakMap<
  object,
  { readonly resources: ReadonlyArray<Any>; readonly options: Options<Any> }
>();

/**
 * Adds implementation-specific query parameters to a query schema
 * {@link schema} built, keeping every family it derived: the way to step one
 * parameter off a derived contract, as an endpoint's
 * `query: (derived) => Query.extend(derived, { … })` does. Each key follows
 * {@link Options.parameters}' rules, and one already declared is replaced.
 *
 * Throws for a schema {@link schema} did not build.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert"
 * import { Schema } from "effect"
 * import { Query, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.String } })
 *
 * const query = Query.extend(Query.schema(Article, { sort: true }), {
 *   includeDeleted: Schema.optionalKey(Schema.Literals(["true", "false"]))
 * })
 * deepStrictEqual(
 *   Schema.decodeUnknownSync(query)({ sort: "-title", includeDeleted: "true" }),
 *   { sort: [{ field: "title", direction: "desc" }], includeDeleted: "true" }
 * )
 * ```
 *
 * @since 0.23.0
 * @category constructors
 */
export function extend<
  Res extends Any,
  O extends Options<Res>,
  const Parameters extends Schema.Struct.Fields,
>(
  derived: QuerySchema<Res, O>,
  parameters: Parameters,
): QuerySchema<Res, O & { readonly parameters: Parameters }>;
// Erased: the rebuilt schema is `schema`'s over the same options plus the
// parameters, which the overload's `QuerySchema` spells.
export function extend(derived: Schema.Top, parameters: Schema.Struct.Fields): Schema.Top {
  const source = built.get(derived);
  if (source === undefined) {
    throw declarationError(
      "Query.extend: the schema was not built by Query.schema, so its families can't be rebuilt",
    );
  }
  return schema(source.resources, {
    ...source.options,
    parameters: { ...source.options.parameters, ...parameters },
  });
}

// ---------------------------------------------------------------------------
// The canonical query string
// ---------------------------------------------------------------------------

/**
 * One flat `(key, value)` query pair, both sides un-encoded — what
 * {@link canonicalPairs} produces and {@link serialise} consumes.
 *
 * @since 0.13.0
 * @category models
 */
export type Pair = CanonicalPair;

/**
 * A query schema {@link canonical} accepts: any codec whose encoded (wire)
 * side is a flat, string-keyed record and whose encoder needs no services —
 * a {@link schema} result, or a consumer's own flat query struct
 * ({@link bracketPageKeys}, say).
 *
 * Each encoded value must have a wire form that decodes back through the
 * same schema: a string, or something `String()` renders faithfully (a
 * number, a boolean). An array is emitted as the repeated key, one pair per
 * item (`tag=a&tag=b`, which `UrlParams.toRecord` decodes back to an
 * array), except `include`, whose comma form is its own encoding. `null`
 * has no wire form and is omitted, like `undefined` — a nullable field
 * round-trips only if its schema decodes an absent key to `null`.
 *
 * @since 0.13.0
 * @category models
 */
export interface FlatQuerySchema extends Schema.Codec<
  unknown,
  Record.ReadonlyRecord<string, unknown>,
  unknown
> {}

/**
 * Serialises ordered query pairs to a query string (no leading `?`): every
 * key and value RFC 3986 percent-encoded with `encodeURIComponent` — spaces
 * are `%20`, never `+`; commas `%2C` — except that `[` and `]` are left
 * readable in keys, and pairs joined with `&`. The result is what
 * `Handlers.offsetPaginationLinks` and its siblings emit:
 * `page[offset]=0&page[limit]=10`.
 *
 * Commas are encoded even where they separate a list (`include=a%2Cb`,
 * `filter[f]=a%2Cb`) and where the filter grammar escapes one (`\,` is
 * `%5C%2C`): the encoding is uniform and `URLSearchParams` / `UrlParams`
 * decode it back to the same record byte for byte, so the string decodes
 * through the same query schema.
 *
 * @example
 * ```ts
 * import { Query } from "@thomasfosterau/effect-jsonapi"
 *
 * Query.serialise([
 *   ["include", "author,comments"],
 *   ["filter[title]", "Hello, world"],
 *   ["page[offset]", "0"]
 * ])
 * // → "include=author%2Ccomments&filter[title]=Hello%2C%20world&page[offset]=0"
 * ```
 *
 * @since 0.13.0
 * @category utils
 */
export const serialise: (pairs: Iterable<Pair>) => string = serialisePairs;

/**
 * The canonically ordered flat pairs of a decoded query — {@link canonical}
 * before serialisation, for callers that assemble the string themselves
 * (the pagination link builders take these as their `query` option and slot
 * the page cursor in).
 *
 * The query is encoded through `schema`, then its pairs are ordered by one
 * rule:
 *
 * 1. `include`
 * 2. `fields[*]`, sorted by type (code-point order)
 * 3. `filter[*]`, in the filter grammar's canonical order (§3.3): shorthand keys sorted by key (code-point order), which is also
 *    how the per-key `filter: { … }` escape hatch is ordered; the group form
 *    in the encoder's pre-order, whose ids are meaningful and never re-sorted
 * 4. `sort`
 * 5. `page[*]`, in the order the page strategy declares its keys — `offset,
 *    limit` / `number, size` / `cursor, size` — the order the pagination link
 *    builders emit, so a `self` link and the canonical string agree
 * 6. any other key (`withCount`, a consumer's own flat schema), sorted by key
 *
 * An absent (`undefined` or `null`) value is omitted, as is a JSON object
 * (it has no flat wire form), an empty string is kept (`key=`), and an array is the repeated key, one pair per item in
 * order (`include` excepted: its comma form) — see {@link FlatQuerySchema}.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Query, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String }
 * })
 * const query = Query.schema(Article, { fields: true, sort: true, page: Query.Page.Offset })
 *
 * Query.canonicalPairs(query)({
 *   page: { limit: 10, offset: 0 },
 *   sort: [{ field: "title", direction: "desc" }],
 *   fields: { articles: ["title"] }
 * })
 * // → [["fields[articles]", "title"], ["sort", "-title"], ["page[offset]", "0"], ["page[limit]", "10"]]
 * ```
 *
 * @since 0.13.0
 * @category utils
 */
export const canonicalPairs = <S extends FlatQuerySchema>(
  schema: S,
): ((decoded: S["Type"]) => ReadonlyArray<Pair>) => {
  const encode = Schema.encodeSync(schema);
  const declared = declaredKeys(schema.ast);
  return (decoded) => orderPairs(encode(decoded), declared);
};

/**
 * The canonical query string of a decoded query: encoded through `schema`,
 * ordered by {@link canonicalPairs}'s one rule (`include`, `fields[*]`,
 * `filter[*]`, `sort`, `page[*]`, then anything else) and serialised by
 * {@link serialise}.
 *
 * Two decoded queries that are equal produce byte-identical strings whatever
 * the wire spelling they came from — key order, `?include=a&include=b`
 * against `?include=a,b`, `filter[f][eq]=v` against `filter[f]=v` — and the
 * string decodes back to the same query through the same schema (an array
 * value is the repeated key, `null` is omitted; see {@link FlatQuerySchema}).
 * It is what a collection document's `self` link carries (JSON:API 1.1
 * requires the query parameters the client provided) and a stable identity
 * for a query: a subscription, a cache tag. A paginated `self` link also
 * carries the page defaults the server applied — the effective page window —
 * see `Handlers.offsetPaginationLinks`.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Query, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: {
 *     title: Schema.NonEmptyString,
 *     status: Resource.attribute(Schema.Literals(["open", "done"]), { filter: true })
 *   }
 * })
 * const query = Query.schema(Article, { fields: true, sort: true, page: Query.Page.Offset, filter: true })
 * const canonical = Query.canonical(query)
 *
 * canonical({
 *   page: { limit: 10, offset: 0 },
 *   filter: { _tag: "Compare", op: "eq", field: "status", value: "open" },
 *   sort: [{ field: "title", direction: "desc" }]
 * })
 * // → "filter[status]=open&sort=-title&page[offset]=0&page[limit]=10"
 *
 * // the same query decoded from any spelling canonicalises identically
 * const decoded = Schema.decodeUnknownSync(query)({
 *   "page[limit]": "10",
 *   sort: "-title",
 *   "filter[status][eq]": "open",
 *   "page[offset]": "0"
 * })
 * canonical(decoded)
 * // → "filter[status]=open&sort=-title&page[offset]=0&page[limit]=10"
 * ```
 *
 * @since 0.13.0
 * @category utils
 */
export const canonical = <S extends FlatQuerySchema>(
  schema: S,
): ((decoded: S["Type"]) => string) => {
  const pairs = canonicalPairs(schema);
  return (decoded) => serialisePairs(pairs(decoded));
};
