import * as Context from "effect/Context";
import * as Option from "effect/Option";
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
