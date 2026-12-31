import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import type * as Schema from "effect/Schema";

// The parts of a `Pagination.Strategy` the query and endpoint derivations
// read. Kept free of imports from the public modules, which both
// `Query` and `Endpoint` load and `Pagination` itself imports.

export const TypeId = "~@thomasfosterau/effect-jsonapi/Pagination/Strategy" as const;

/** The page size a strategy resolves when neither the request nor the endpoint names one. */
export const DEFAULT_SIZE = 25;

/** The largest page size a client may ask for, unless the endpoint names its own cap. */
export const MAX_SIZE = 100;

/** A cap that is a number, or none for `Infinity`, the explicit opt-out. */
export const capOf = (max: number): Option.Option<number> =>
  Number.isFinite(max) ? Option.some(max) : Option.none();

/** The size a request with none gets: the default, under the cap. */
export const defaultSizeOf = (max: number): Option.Option<number> =>
  Option.map(capOf(max), (cap) => Math.min(DEFAULT_SIZE, cap));
export type TypeId = typeof TypeId;

export interface PageStrategy {
  readonly [TypeId]: TypeId;
  readonly fields: Schema.Struct.Fields;
  readonly errors: ReadonlyArray<Schema.Top>;
  readonly profiles: ReadonlyArray<string>;
}

/** An endpoint's `page` option: page fields, or a strategy carrying them. */
export type PageOption = Schema.Struct.Fields | PageStrategy;

/** The page fields of a `page` option. */
export type FieldsOf<P> = P extends PageStrategy ? P["fields"] : P;

/** The errors a `page` option's strategy declares, none for bare fields. */
export type ErrorsOf<P> = [P] extends [never]
  ? readonly []
  : P extends PageStrategy
    ? P["errors"]
    : readonly [];

const isPageStrategy = (page: PageOption): page is PageStrategy => TypeId in page;

export const fieldsOf = (page: PageOption): Schema.Struct.Fields =>
  isPageStrategy(page) ? page.fields : page;

export const errorsOf = (page: PageOption): ReadonlyArray<Schema.Top> =>
  isPageStrategy(page) ? page.errors : [];

export const profilesOf = (page: PageOption): ReadonlyArray<string> =>
  isPageStrategy(page) ? page.profiles : [];

/**
 * The strategy a paged endpoint was built with, as an endpoint annotation the
 * generic handlers (`ResourceService.layer`) read to resolve a request's page
 * and write its links and `meta`. `Option.none()` for bare page fields or no
 * `page` at all.
 */
export class EndpointPaging extends Context.Service<EndpointPaging, Option.Option<PageStrategy>>()(
  "effect-jsonapi/EndpointPaging",
) {}

/** The {@link EndpointPaging} annotation of a `page` option. */
export const pagingOf = (page?: PageOption): Option.Option<PageStrategy> =>
  Option.filter(Option.fromUndefinedOr(page), isPageStrategy);

// ---------------------------------------------------------------------------
// The offset/limit window of a list query
// ---------------------------------------------------------------------------

// The resolved pages of the `Pagination` strategies, recognised by shape:
// a service is per resource, so a list query's `pagination` is untyped.
const isOffsetPage = (
  page: unknown,
): page is { readonly offset: number; readonly limit: Option.Option<number> } =>
  Predicate.hasProperty(page, "offset") &&
  Predicate.isNumber(page.offset) &&
  Predicate.hasProperty(page, "limit") &&
  Option.isOption(page.limit);
const isNumberPage = (
  page: unknown,
): page is { readonly number: number; readonly size: Option.Option<number> } =>
  Predicate.hasProperty(page, "number") &&
  Predicate.isNumber(page.number) &&
  Predicate.hasProperty(page, "size") &&
  Option.isOption(page.size);

/**
 * The offset/limit window a list query resolves to: the strategy's resolved
 * `pagination` page when the endpoint takes one, else the bare `page` fields
 * (`page[offset]` / `page[limit]`, or `page[number]` / `page[size]`).
 *
 * @internal
 */
export interface Window {
  readonly offset: Option.Option<number>;
  readonly limit: Option.Option<number>;
}

/**
 * @internal
 */
export const windowOf = (query: {
  readonly page?: Record.ReadonlyRecord<string, string | number>;
  readonly pagination?: unknown;
}): Window => {
  const resolved = query.pagination;
  if (isOffsetPage(resolved)) {
    return { offset: Option.some(resolved.offset), limit: resolved.limit };
  }
  if (isNumberPage(resolved)) {
    return {
      offset: Option.map(resolved.size, (size) => (resolved.number - 1) * size),
      limit: resolved.size,
    };
  }
  const at = (key: string) =>
    Option.filter(Option.fromUndefinedOr(query.page?.[key]), Predicate.isNumber);
  return Option.isSome(at("number")) || Option.isSome(at("size"))
    ? {
        limit: at("size"),
        offset: Option.map(
          at("size"),
          (size) => (Option.getOrElse(at("number"), () => 1) - 1) * size,
        ),
      }
    : { limit: at("limit"), offset: at("offset") };
};
