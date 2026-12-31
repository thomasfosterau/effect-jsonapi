/**
 * JSON:API's filter, sort and page parameters as effect-ext's `Query`, the
 * filter language a read accepts (effect-domain ADR-0006).
 *
 * @since 0.1.0
 */
import * as Array from "effect/Array";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Query from "@thomasfosterau/effect-ext/Query";
import type { Filter, ResourceService } from "@thomasfosterau/effect-jsonapi";

/** A decoded literal as a query compares it: an `Option` field's by its inner value. */
// oxlint-disable-next-line effect/no-unknown-parameters, effect/no-unknown-returns -- `Filter.Node` types its literals `unknown`; the endpoint's schema already decoded them
const literal = (value: unknown): unknown =>
  Option.isOption(value) ? Option.getOrUndefined(value) : value;

const negations = {
  eq: "ne",
  ne: "eq",
  lt: "gte",
  gte: "lt",
  gt: "lte",
  lte: "gt",
} as const satisfies Record<Query.CompareOp, Query.CompareOp>;

/** `test` holds and `field` has a value: a negated test is UNKNOWN on a missing value. */
const present = (field: string, test: Query.Expr): Query.Expr =>
  Query.and({ _tag: "Present", field }, test);

/**
 * A custom filter operator (`Filter.able`'s `custom`), which has no `Query`
 * counterpart. Derived resources declare none; {@link toExpr} throws it for a
 * hand-written resource that does.
 *
 * @category errors
 * @since 0.1.0
 */
export class UnsupportedOperator extends Schema.TaggedError<
  UnsupportedOperator,
  { readonly brand: unique symbol }
>()("UnsupportedOperator", { field: Schema.String, op: Schema.String }) {}

const translate = (node: Filter.Node, negated: boolean): Query.Expr =>
  Match.valueTags(node, {
    Compare: ({ field, op, value }): Query.Expr => ({
      _tag: "Compare",
      field,
      op: negated ? negations[op] : op,
      value: literal(value),
    }),
    In: ({ field, values }): Query.Expr => {
      const test: Query.Expr = { _tag: "In", field, values: Array.map(values, literal) };
      return negated ? present(field, Query.not(test)) : test;
    },
    NotIn: ({ field, values }): Query.Expr => {
      const test: Query.Expr = { _tag: "In", field, values: Array.map(values, literal) };
      return negated ? test : present(field, Query.not(test));
    },
    Text: ({ field, op, value }): Query.Expr => {
      const test: Query.Expr = { _tag: "Text", field, op, value };
      return negated ? present(field, Query.not(test)) : test;
    },
    IsNull: ({ field, negated: notNull }): Query.Expr => {
      const test: Query.Expr = { _tag: "Present", field };
      return notNull !== negated ? test : Query.not(test);
    },
    Custom: ({ field, op }): Query.Expr => {
      throw new UnsupportedOperator({ field, op });
    },
    And: ({ members }): Query.Expr => {
      const translated = Array.map(members, (member) => translate(member, negated));
      return negated ? Query.or(...translated) : Query.and(...translated);
    },
    Or: ({ members }): Query.Expr => {
      const translated = Array.map(members, (member) => translate(member, negated));
      return negated ? Query.and(...translated) : Query.or(...translated);
    },
    Not: ({ member }): Query.Expr => translate(member, !negated),
  });

/**
 * The `Query` filter that holds exactly where the filter profile's tree is
 * TRUE. The profile's logic is three-valued (a comparison with a missing value
 * is UNKNOWN, and so is its negation), where `Query` is two-valued, so a
 * negation is pushed down to the comparisons (De Morgan's laws) and each
 * negated test is guarded by `Present` on its field. A decoded `Option`
 * literal compares by its inner value, as a read's rows do. A custom operator
 * (`Filter.custom`) has no translation, and throws {@link UnsupportedOperator}: the derived resources
 * declare none.
 *
 * @example
 * ```ts
 * import { Filter } from "@thomasfosterau/effect-jsonapi"
 * import { Filter as DomainFilter } from "@thomasfosterau/effect-jsonapi-domain"
 * import * as Query from "@thomasfosterau/effect-ext/Query"
 * import { deepStrictEqual } from "node:assert"
 *
 * const tree: Filter.Node = { _tag: "Not", member: Filter.eq("status", "draft") }
 * const query = Query.where(Query.make(), DomainFilter.toExpr(tree))
 * deepStrictEqual(
 *   Query.run(query, [{ status: "draft" }, { status: "published" }, {}]),
 *   [{ status: "published" }],
 * )
 * ```
 *
 * @category translation
 * @since 0.1.0
 */
export const toExpr = (node: Filter.Node): Query.Expr => translate(node, false);

/**
 * A decoded sort term, as `?sort=` and `ResourceService.ListQuery` carry it.
 *
 * @category models
 * @since 0.1.0
 */
export interface SortTerm {
  readonly field: string;
  readonly direction: "asc" | "desc";
}

/**
 * A collection's window: how many rows to skip and how many to take.
 *
 * @category models
 * @since 0.1.0
 */
export interface Window {
  readonly offset: number;
  readonly limit: Option.Option<number>;
}

const isFilterNode = (value: unknown): value is Filter.Node =>
  Predicate.hasProperty(value, "_tag") && Predicate.isString(value._tag);

// oxlint-disable-next-line effect/no-unknown-parameters -- `ListQuery.pagination` is each strategy's own page, typed `unknown`
const numberAt = (record: unknown, key: string): Option.Option<number> =>
  Predicate.hasProperty(record, key)
    ? Option.liftPredicate(Number(record[key]), Number.isFinite)
    : Option.none();

/**
 * The window a collection request asks for: the resolved page of an endpoint
 * paged by an offset or page-number `Pagination` strategy, else its bare
 * `page[offset]` / `page[limit]` or `page[number]` / `page[size]`, else the
 * whole collection.
 *
 * @category translation
 * @since 0.1.0
 */
export const windowOf = (
  page?: Record.ReadonlyRecord<string, string | number>,
  // oxlint-disable-next-line effect/no-unknown-parameters -- `ListQuery.pagination` is each strategy's own page, typed `unknown`
  pagination?: unknown,
): Window => {
  const source = pagination ?? page;
  const limitOf = (key: string): Option.Option<number> =>
    Predicate.hasProperty(source, key) && Option.isOption(source[key])
      ? Option.flatMap(source[key], (value) => Option.liftPredicate(Number(value), Number.isFinite))
      : numberAt(source, key);
  const size = limitOf("size");
  if (Option.isSome(size) || Predicate.hasProperty(source, "number")) {
    const number = Option.getOrElse(numberAt(source, "number"), () => 1);
    return {
      offset: Option.match(size, { onNone: () => 0, onSome: (n) => (number - 1) * n }),
      limit: size,
    };
  }
  return {
    offset: Option.getOrElse(numberAt(source, "offset"), () => 0),
    limit: limitOf("limit"),
  };
};

/**
 * The `Query` a collection request asks for: its filter tree (the filter
 * grammar's, from an endpoint declaring `filter: true`), its sort terms with
 * the id breaking ties so offset pages neither repeat nor skip, and its
 * window. A filter that is not a grammar tree, such as an equality map,
 * filters nothing. Sorting is the read's: a missing value sorts first
 * ascending, where the filter profile puts NULL last.
 *
 * @category translation
 * @since 0.1.0
 */
export const toQuery = <A>(
  request: Pick<ResourceService.ListQuery, "filter" | "sort" | "page" | "pagination">,
): Query.Query<A> => {
  const window = windowOf(request.page, request.pagination);
  const sort = request.sort ?? [];
  const tieBreak: ReadonlyArray<SortTerm> = Array.some(sort, (term) => term.field === "id")
    ? []
    : [{ field: "id", direction: "asc" }];
  return {
    filter: isFilterNode(request.filter) ? toExpr(request.filter) : Query.all,
    sort: Array.map([...sort, ...tieBreak], ({ field, direction }) => ({ field, direction })),
    offset: window.offset,
    limit: window.limit,
  };
};
