import type * as Schema from "effect/Schema";

// The parts of a `Pagination.Strategy` the query and endpoint derivations
// read. Kept free of imports from the public modules, which both
// `Query` and `Endpoint` load and `Pagination` itself imports.

export const TypeId = "~@thomasfosterau/effect-jsonapi/Pagination/Strategy" as const;
export type TypeId = typeof TypeId;

interface ErrorWire {
  readonly wire: Schema.Top;
  readonly status: number;
}

export interface PageStrategy {
  readonly [TypeId]: TypeId;
  readonly fields: Schema.Struct.Fields;
  readonly errors: ReadonlyArray<ErrorWire>;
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

export const errorsOf = (page: PageOption): ReadonlyArray<ErrorWire> =>
  isPageStrategy(page) ? page.errors : [];

export const profilesOf = (page: PageOption): ReadonlyArray<string> =>
  isPageStrategy(page) ? page.profiles : [];
