/**
 * Pagination strategies: one value bundling a pagination style's `page[*]`
 * query fields, the errors and profiles it declares, how a request's page is
 * resolved, and the links and `meta` a served page writes. An endpoint takes a
 * strategy as its `page` option; its handler pages through the same value, so
 * switching styles changes the strategy and not the handler's shape.
 *
 * @since 0.25.0
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import type * as Schema from "effect/Schema";
import * as CursorPagination from "./CursorPagination.js";
import type { LinksValue, MetaValue, PaginationLinksOptions } from "./Handlers.js";
import { numberPaginationLinks, offsetPaginationLinks } from "./Handlers.js";
import type * as Query from "./Query.js";
import { Page as QueryPage } from "./Query.js";
import type * as Sort from "./Sort.js";
import * as internal from "./internal/pagination.js";
import type { NoMembers } from "./Document.js";

/**
 * The key that marks a value as a {@link Strategy}.
 *
 * @since 0.25.0
 * @category symbols
 */
export const TypeId: internal.TypeId = internal.TypeId;

/**
 * The type of {@link TypeId}.
 *
 * @since 0.25.0
 * @category symbols
 */
export type TypeId = internal.TypeId;

/**
 * The page size {@link offset} and {@link number} resolve for a request that
 * names none, when the endpoint names no default of its own (capped by its
 * maximum).
 *
 * @since 0.30.0
 * @category constants
 */
export const DEFAULT_SIZE: number = internal.DEFAULT_SIZE;

/**
 * The largest page size {@link offset}, {@link number}, {@link cursor},
 * `Query.Page`'s constants and factories, and `SqlService` serve unless the
 * endpoint names its own: a denial-of-service guard. Pass `Infinity` as the
 * maximum to lift it.
 *
 * @since 0.30.0
 * @category constants
 */
export const MAX_SIZE: number = internal.MAX_SIZE;

/**
 * What an endpoint's `page` option accepts: a {@link Strategy}, or bare
 * `Schema.Struct.Fields` (each key a `page[<key>]` parameter) with no
 * strategy behind them.
 *
 * @since 0.25.0
 * @category models
 */
export type PageOption = internal.PageOption;

/**
 * The page fields of a `page` option: a strategy's `fields`, or the fields
 * themselves.
 *
 * @since 0.25.0
 * @category type-level
 */
export type FieldsOf<P> = internal.FieldsOf<P>;

/**
 * The error classes a `page` option's strategy declares, which an endpoint
 * taking it adds to its own `error`; none for bare fields.
 *
 * @since 0.25.0
 * @category type-level
 */
export type ErrorsOf<P> = internal.ErrorsOf<P>;

/**
 * An error a strategy declares: an `ApiError.make` class or any other error
 * schema.
 *
 * @since 0.25.0
 * @category models
 */
export type ErrorClass = Schema.Top;

/**
 * The error a strategy's {@link Strategy.resolve} fails with: an instance of
 * any of its declared error classes.
 *
 * @since 0.25.0
 * @category type-level
 */
export type ErrorOf<Errors extends ReadonlyArray<ErrorClass>> = Errors[number] extends infer C
  ? C extends abstract new (...args: never) => infer I
    ? I
    : never
  : never;

/**
 * The parts of a decoded request a strategy resolves a page from: the decoded
 * `page` member and, where the endpoint declares one, the `sort`. Pass the
 * handler's whole decoded query.
 *
 * @since 0.25.0
 * @category models
 */
export interface Request<Fields extends Schema.Struct.Fields> {
  readonly page?: Schema.Struct.Type<Fields>;
  readonly sort?: ReadonlyArray<Sort.Term>;
}

/**
 * A pagination style as one value.
 *
 * - `fields` are its `page[*]` query parameters, which an endpoint taking the
 *   strategy as `page` declares.
 * - `errors` and `profiles` are added to the endpoint's own `error` and
 *   `profiles`.
 * - `resolve` turns a decoded request into the `Page` the handler fetches,
 *   filling in defaults and failing with the strategy's errors.
 * - `links` and `meta` build the document's pagination links and `meta` from
 *   the page and what the handler `Served`: a total for offset and number
 *   pages, the first and last cursors for cursor pages.
 *
 * Build one with {@link offset}, {@link number}, {@link cursor}, or
 * {@link make} for a style of your own.
 *
 * @since 0.25.0
 * @category models
 */
export interface Strategy<
  Fields extends Schema.Struct.Fields,
  Page,
  Served,
  Errors extends ReadonlyArray<ErrorClass> = readonly [],
> extends Definition<Fields, Page, Served, Errors> {
  readonly [TypeId]: TypeId;
  readonly errors: Errors;
  readonly profiles: ReadonlyArray<string>;
  readonly meta: (page: Page, served: Served) => Option.Option<MetaValue>;
}

/**
 * What {@link make} builds a {@link Strategy} from: the strategy's members,
 * with `errors` and `profiles` defaulting to none and `meta` to no `meta`.
 *
 * @since 0.25.0
 * @category models
 */
export interface Definition<
  Fields extends Schema.Struct.Fields,
  Page,
  Served,
  Errors extends ReadonlyArray<ErrorClass> = readonly [],
> {
  /** The style's name, such as `"offset"` or `"cursor"`. */
  readonly name: string;
  readonly fields: Fields;
  readonly errors?: Errors;
  readonly profiles?: ReadonlyArray<string>;
  readonly resolve: (request: Request<Fields>) => Effect.Effect<Page, ErrorOf<Errors>>;
  readonly links: (
    path: string,
    page: Page,
    served: Served,
    options?: PaginationLinksOptions,
  ) => LinksValue;
  readonly meta?: (page: Page, served: Served) => Option.Option<MetaValue>;
}

/**
 * The `Page` a strategy resolves to.
 *
 * @since 0.25.0
 * @category type-level
 */
export type PageOf<S> = S extends Strategy<infer _F, infer P, infer _S, infer _E> ? P : never;

/**
 * The `Served` a strategy's links and `meta` read.
 *
 * @since 0.25.0
 * @category type-level
 */
export type ServedOf<S> = S extends Strategy<infer _F, infer _P, infer V, infer _E> ? V : never;

/**
 * Whether a value is a {@link Strategy}.
 *
 * @since 0.25.0
 * @category guards
 */
export const isStrategy = (
  input: unknown,
): input is Strategy<Schema.Struct.Fields, unknown, unknown> =>
  Predicate.hasProperty(input, TypeId);

/**
 * Builds a {@link Strategy} for a pagination style of your own. `errors` and
 * `profiles` default to none.
 *
 * @example
 * ```ts
 * import { Effect, Option, Schema } from "effect"
 * import { Pagination } from "@thomasfosterau/effect-jsonapi"
 * import { deepStrictEqual } from "node:assert"
 *
 * // `?page[day]=2026-12-01`: one day's entries per page
 * const byDay = Pagination.make({
 *   name: "day",
 *   fields: { day: Schema.optionalKey(Schema.String) },
 *   resolve: (request) => Effect.succeed(request.page?.day ?? "2026-12-01"),
 *   links: (path, day, served: { readonly previous: string }) => ({
 *     self: `${path}?page[day]=${day}`,
 *     prev: `${path}?page[day]=${served.previous}`
 *   }),
 *   meta: () => Option.none()
 * })
 *
 * deepStrictEqual(Effect.runSync(byDay.resolve({})), "2026-12-01")
 * ```
 *
 * @since 0.25.0
 * @category constructors
 */
export function make<
  const Fields extends Schema.Struct.Fields,
  Page,
  Served,
  const Errors extends ReadonlyArray<ErrorClass> = readonly [],
>(definition: Definition<Fields, Page, Served, Errors>): Strategy<Fields, Page, Served, Errors>;
// Erased: `Errors` defaults to `readonly []` and is inferred from `errors`
// whenever it is given, so an omitted list is the empty tuple.
export function make<Page, Served>(
  definition: Definition<Schema.Struct.Fields, Page, Served, ReadonlyArray<ErrorClass>>,
): Strategy<Schema.Struct.Fields, Page, Served, ReadonlyArray<ErrorClass>> {
  return {
    [TypeId]: TypeId,
    name: definition.name,
    fields: definition.fields,
    errors: definition.errors ?? [],
    profiles: definition.profiles ?? [],
    resolve: definition.resolve,
    links: definition.links,
    meta: definition.meta ?? (() => Option.none()),
  };
}

/**
 * What an offset or number page's handler served: the unpaged total, which
 * the `last` link and `meta.totalCount` are computed from.
 *
 * @since 0.25.0
 * @category models
 */
export interface Total {
  readonly total: number;
}

const totalCount = (_: OffsetPage | NumberPage, served: Total): Option.Option<MetaValue> =>
  Option.some({ totalCount: served.total });

/**
 * An offset page as the handler fetches it: skip `offset` items and take
 * `limit`, or every remaining item when `limit` is `Option.none()`.
 *
 * @since 0.25.0
 * @category models
 */
export interface OffsetPage {
  readonly offset: number;
  readonly limit: Option.Option<number>;
}

/**
 * Offset pagination, `?page[offset]=20&page[limit]=10`, over
 * `Query.Page.offset` and `Handlers.offsetPaginationLinks`. The options bound
 * and default the page as `Query.Page.offset`'s do; `resolve` applies the
 * defaults to a request with no `page[*]` at all as well. `limit` is at most
 * `maxLimit` ({@link MAX_SIZE} unless given), and a request with none gets
 * `defaultLimit`, else {@link DEFAULT_SIZE} under the cap; only
 * `maxLimit: Infinity` with no `defaultLimit` resolves to every item. The
 * handler serves the total, and `meta` writes it as `meta.totalCount`.
 *
 * @example
 * ```ts
 * import { Effect, Option, Schema } from "effect"
 * import { Endpoint, Pagination, Resource } from "@thomasfosterau/effect-jsonapi"
 * import { deepStrictEqual } from "node:assert"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.String } })
 * const pages = Pagination.offset({ maxLimit: 100, defaultLimit: 10 })
 *
 * Endpoint.list(Article, { page: pages })
 *
 * const page = Effect.runSync(pages.resolve({ page: { offset: 10, limit: 10 } }))
 * deepStrictEqual(page, { offset: 10, limit: Option.some(10) })
 * deepStrictEqual(pages.links("/articles", page, { total: 25 }).next,
 *   "/articles?page[offset]=20&page[limit]=10")
 * ```
 *
 * @since 0.25.0
 * @category constructors
 */
export const offset = <const O extends Query.OffsetPageOptions = NoMembers>(
  options?: O,
): Strategy<Query.OffsetPageFields<O>, OffsetPage, Total> => {
  const fields = QueryPage.offset(options);
  return make({
    name: "offset",
    fields,
    resolve: (request) => {
      const page: { readonly offset?: number; readonly limit?: number } = request.page ?? {};
      return Effect.succeed({
        offset: page.offset ?? options?.defaultOffset ?? 0,
        limit: Option.orElse(Option.fromUndefinedOr(page.limit ?? options?.defaultLimit), () =>
          internal.defaultSizeOf(options?.maxLimit ?? internal.MAX_SIZE),
        ),
      });
    },
    links: (path, page: OffsetPage, served: Total, linkOptions) =>
      offsetPaginationLinks(
        path,
        Option.match(page.limit, {
          onNone: () => ({ offset: page.offset }),
          onSome: (limit) => ({ offset: page.offset, limit }),
        }),
        served.total,
        linkOptions,
      ),
    meta: totalCount,
  });
};

/**
 * A page-number page as the handler fetches it: the 1-based page `number` of
 * `size` items, or every item when `size` is `Option.none()`.
 *
 * @since 0.25.0
 * @category models
 */
export interface NumberPage {
  readonly number: number;
  readonly size: Option.Option<number>;
}

/**
 * Page-number pagination, `?page[number]=3&page[size]=10`, over
 * `Query.Page.number` and `Handlers.numberPaginationLinks`: the page-number
 * twin of {@link offset}, with `maxSize` and `defaultSize` bounding and
 * defaulting `size` as `maxLimit` and `defaultLimit` do `limit`.
 *
 * @example
 * ```ts
 * import { Effect, Option } from "effect"
 * import { Pagination } from "@thomasfosterau/effect-jsonapi"
 * import { deepStrictEqual } from "node:assert"
 *
 * const pages = Pagination.number({ defaultSize: 10 })
 * const page = Effect.runSync(pages.resolve({}))
 *
 * deepStrictEqual(page, { number: 1, size: Option.some(10) })
 * deepStrictEqual(pages.links("/articles", page, { total: 25 }).last,
 *   "/articles?page[number]=3&page[size]=10")
 * ```
 *
 * @since 0.25.0
 * @category constructors
 */
export const number = <const O extends Query.NumberPageOptions = NoMembers>(
  options?: O,
): Strategy<Query.NumberPageFields<O>, NumberPage, Total> => {
  const fields = QueryPage.number(options);
  return make({
    name: "number",
    fields,
    resolve: (request) => {
      const page: { readonly number?: number; readonly size?: number } = request.page ?? {};
      return Effect.succeed({
        number: page.number ?? options?.defaultNumber ?? 1,
        size: Option.orElse(Option.fromUndefinedOr(page.size ?? options?.defaultSize), () =>
          internal.defaultSizeOf(options?.maxSize ?? internal.MAX_SIZE),
        ),
      });
    },
    links: (path, page: NumberPage, served: Total, linkOptions) =>
      numberPaginationLinks(
        path,
        Option.match(page.size, {
          onNone: () => ({ number: page.number }),
          onSome: (size) => ({ number: page.number, size }),
        }),
        served.total,
        linkOptions,
      ),
    meta: totalCount,
  });
};

/**
 * Options of {@link cursor}: the profile's {@link CursorPagination.Options},
 * and the order its cursors are positions in.
 *
 * @since 0.25.0
 * @category models
 */
export interface CursorOptions extends CursorPagination.Options {
  /**
   * The order the collection is paged in: a list of sort terms, or a
   * `Relationship.paginated` descriptor, whose declared `order` it reads. A
   * request whose `sort` is another order is answered with
   * `CursorPagination.UnsupportedSort`, since a cursor is a position in one
   * order. Omit it to page in whatever order the request sorts by.
   */
  readonly order?:
    | ReadonlyArray<Sort.Term>
    | { readonly order: Option.Option<ReadonlyArray<Sort.Term>> };
}

/**
 * A cursor page as the handler fetches it: the profile's
 * {@link CursorPagination.Page}, and the `order` to page in, the request's
 * `sort` or else the strategy's declared order.
 *
 * @since 0.25.0
 * @category models
 */
export interface CursorPage extends CursorPagination.Page {
  readonly order: Option.Option<ReadonlyArray<Sort.Term>>;
}

/**
 * What a cursor page's handler served: the profile's
 * {@link CursorPagination.Served} cursors, and the optional members of its
 * `meta.page`.
 *
 * @since 0.25.0
 * @category models
 */
export interface CursorServed extends CursorPagination.Served {
  /** The exact number of items in the collection: `meta.page.total`. */
  readonly total?: number;
  /** An estimate of it: `meta.page.estimatedTotal.bestGuess`. */
  readonly estimatedTotal?: number;
  /**
   * Whether a range request matched more items than the page holds:
   * `meta.page.rangeTruncated`.
   */
  readonly rangeTruncated?: boolean;
}

const sameOrder = (left: ReadonlyArray<Sort.Term>, right: ReadonlyArray<Sort.Term>): boolean =>
  left.length === right.length &&
  Array.every(
    left,
    (term, index) =>
      term.field === right[index]?.field && term.direction === right[index]?.direction,
  );

const cursorMeta = (_: CursorPage, served: CursorServed): Option.Option<MetaValue> => {
  const members: Record.ReadonlyRecord<string, Option.Option<unknown>> = {
    total: Option.fromUndefinedOr(served.total),
    estimatedTotal: Option.map(Option.fromUndefinedOr(served.estimatedTotal), (bestGuess) => ({
      bestGuess,
    })),
    rangeTruncated: served.rangeTruncated === true ? Option.some(true) : Option.none(),
  };
  const page = Record.getSomes(members);
  return Record.isEmptyRecord(page) ? Option.none() : Option.some({ page });
};

/**
 * The [Cursor Pagination profile](https://jsonapi.org/profiles/ethanresnick/cursor-pagination/)
 * as a strategy, over the {@link CursorPagination} module: `page[size]` /
 * `page[after]` / `page[before]`, the profile's errors and URI (which an
 * endpoint taking the strategy declares and names), `resolve` as
 * `CursorPagination.resolve`, the profile's `prev` / `next` links and its
 * `meta.page`.
 *
 * With an `order`, such as a paginated relationship's declared one, a request
 * sorting by anything else fails with `CursorPagination.UnsupportedSort`; the
 * resolved page's `order` is the one to page in.
 *
 * @example
 * ```ts
 * import { Effect, Option, Schema } from "effect"
 * import { Endpoint, Pagination, Resource } from "@thomasfosterau/effect-jsonapi"
 * import { deepStrictEqual } from "node:assert"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.String } })
 * const pages = Pagination.cursor({
 *   defaultSize: 10,
 *   maxSize: 50,
 *   order: [{ field: "title", direction: "asc" }]
 * })
 *
 * // declares page[size] / page[after] / page[before], the profile's errors
 * // and its URI on the response media type
 * Endpoint.list(Article, { page: pages, sort: true })
 *
 * const page = Effect.runSync(pages.resolve({ page: { after: "a2" } }))
 * deepStrictEqual(page.order, Option.some([{ field: "title", direction: "asc" }]))
 * deepStrictEqual(
 *   pages.links("/articles", page, {
 *     first: Option.some("a3"),
 *     last: Option.some("a12"),
 *     hasPrev: Option.some(true),
 *     hasNext: Option.some(false)
 *   }),
 *   {
 *     self: "/articles?page[size]=10&page[after]=a2",
 *     prev: "/articles?page[size]=10&page[before]=a3",
 *     next: null
 *   }
 * )
 * ```
 *
 * @since 0.25.0
 * @category constructors
 */
export const cursor = (
  options: CursorOptions,
): Strategy<
  CursorPagination.PageFields,
  CursorPage,
  CursorServed,
  typeof CursorPagination.Errors
> => {
  const declared = Option.flatMap(
    Option.fromUndefinedOr(options.order),
    (order): Option.Option<ReadonlyArray<Sort.Term>> =>
      "order" in order ? order.order : Option.some(order),
  );
  return make({
    name: "cursor",
    fields: CursorPagination.page(),
    errors: CursorPagination.Errors,
    profiles: [CursorPagination.PROFILE_URI],
    resolve: (request) => {
      const requested = Option.filter(
        Option.fromUndefinedOr(request.sort),
        Array.isReadonlyArrayNonEmpty,
      );
      const unsupported = Option.exists(declared, (order) =>
        Option.exists(requested, (sort) => !sameOrder(sort, order)),
      );
      return unsupported
        ? Effect.fail(new CursorPagination.UnsupportedSort())
        : Effect.map(CursorPagination.resolve(request.page ?? {}, options), (page): CursorPage => ({
            ...page,
            order: Option.orElse(requested, () => declared),
          }));
    },
    links: (path, page: CursorPage, served: CursorServed, linkOptions) =>
      CursorPagination.links(path, page, served, linkOptions),
    meta: cursorMeta,
  });
};
